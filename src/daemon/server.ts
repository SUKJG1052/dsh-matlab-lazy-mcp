import { mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { removeLegacyLogs } from '../matlab/cleanup.js'
import {
  MatlabProcessManager,
  MatlabStartupError,
} from '../matlab/process.js'
import {
  decodeJsonObject,
  FULL_JSON_DECODE_LIMIT_BYTES,
  inspectMessageMetadata,
  jsonRpcIdKey,
  LineFramer,
  rewriteMessageId,
  serializeJsonRpcLine,
  type JsonRpcId,
  type JsonRpcMetadata,
} from '../protocol/jsonrpc-framer.js'
import {
  computeCacheFingerprint,
  DiscoveryCache,
  GATEWAY_CACHEABLE_METHODS,
} from './cache.js'
import {
  classifyOfficialServerFailure,
  formatAgentDiagnosticMessage,
} from '../utils/diagnostics.js'
import { OfficialServerManager, type OfficialServerExitInfo } from './official-server.js'
import {
  DiagnosticRingBuffer,
  flushDiagnosticsToPluginStatus,
  MatlabStateMachine,
  type MatlabProcessController,
  type MatlabState,
} from './state-machine.js'

export const MATLAB_REQUEST_METHODS = new Set<string>([
  'tools/call',
  'resources/read',
  'prompts/get',
  'completion/complete',
])

export const DEFAULT_SHUTDOWN_GRACE_MS = 150
export const DEFAULT_INITIAL_CLIENT_TIMEOUT_MS = 15_000
const REVERSE_REQ_PREFIX = '__dsh_srv_req_'

const NEWLINE_BUF = Buffer.from('\n', 'utf8')

interface ClientSession {
  id: string
  socket: net.Socket
  framer: LineFramer
  lastInitParams?: Record<string, unknown>
  lastInitProtocol?: string
  activeUpstreamIds: Set<number>
  halfClosed: boolean
  pendingLocalTasks: number
}

function extractResultProtocol(result: unknown): string | undefined {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const version = (result as Record<string, unknown>).protocolVersion
    if (typeof version === 'string' && version.trim() !== '') {
      return version.trim()
    }
  }
  return undefined
}

interface PendingRequest {
  upstreamId: number
  sessionId: string
  originalId: JsonRpcId
  clientKey: string
  reqKey: string
  method: string
  isMatlabMethod: boolean
  detached?: boolean
  sentServerGen: number | null
  protocol?: string
  requestedProtocol?: string
  paramsKey?: string
}

interface PendingReverseRequest {
  reverseId: string
  serverId: JsonRpcId
  sessionId: string
  serverGen: number
}

export interface DaemonServerOptions {
  pipeName: string
  dataDir: string
  stateDir?: string
  tmpDir?: string
  bootDir?: string
  mcpLogsDir?: string
  serverExe: string
  serverArgs: string[]
  workspace: string
  bootScript: string
  matlabExe?: string
  idleTimeoutSeconds?: number
  idleTimeoutMs?: number
  tmpMaxSizeMiB?: number
  sessionFile?: string
  sessionWaitMs?: number
  shutdownGraceMs?: number
  initialClientTimeoutMs?: number
  initTimeoutMs?: number
  env?: NodeJS.ProcessEnv
  diagnostics?: DiagnosticRingBuffer
  processManager?: MatlabProcessController
}

/**
 * Multi-client Windows Named Pipe MCP daemon.
 *
 * Responsibilities:
 * - Serves cached discovery requests (`initialize`, `tools/list`, etc.) and `ping`
 *   with zero MATLAB or official-server process cost.
 * - Lazily starts and shares a single MATLAB process + single official MCP server
 *   across concurrent DSH sessions, multiplexing JSON-RPC IDs cleanly.
 * - Preserves zero-deserialization passthrough for responses >= 1 MiB.
 * - Reclaims idle MATLAB (and official server when discovery cache is warm) and
 *   exits cleanly after all bridge clients disconnect.
 */
export class DaemonServer {
  readonly pipeName: string
  readonly dataDir: string
  readonly stateDir: string
  readonly tmpDir: string
  readonly bootDir: string
  readonly mcpLogsDir: string
  readonly diagnostics: DiagnosticRingBuffer
  readonly cache: DiscoveryCache
  readonly stateMachine: MatlabStateMachine
  readonly officialServer: OfficialServerManager
  readonly closed: Promise<void>

  private readonly shutdownGraceMs: number
  private readonly initialClientTimeoutMs: number
  private readonly idleTimeoutMs: number
  private readonly serverExe: string
  private readonly matlabExe?: string
  private readonly processManager: MatlabProcessController
  private readonly sessions = new Map<string, ClientSession>()
  private readonly upstreamPending = new Map<number, PendingRequest>()
  private readonly clientToUpstream = new Map<string, Set<number>>()
  private readonly reversePending = new Map<string, PendingReverseRequest>()
  private readonly serverInFlight = new Set<string>()

  private server: net.Server | null = null
  private nextSessionSeq = 1
  private nextUpstreamId = 1
  private nextReverseReqSeq = 1
  private lastActiveSessionId: string | null = null
  private lastInitParams?: Record<string, unknown>
  private lastInitProtocol?: string
  private lastInitResult?: unknown
  private directInitInFlight: Promise<void> | null = null
  private resolveDirectInit: (() => void) | null = null
  private directInitUpstreamId: number | null = null
  private pendingInitializedNotification = false
  private shutdownTimer: NodeJS.Timeout | null = null
  private initialClientTimer: NodeJS.Timeout | null = null
  private officialIdleTimer: NodeJS.Timeout | null = null
  private shutdownPromise: Promise<void> | null = null
  private shuttingDown = false
  private resolveClosed!: () => void

  constructor(options: DaemonServerOptions) {
    this.pipeName = options.pipeName
    this.dataDir = path.resolve(options.dataDir)
    this.stateDir = options.stateDir ?? path.join(this.dataDir, 'state')
    this.tmpDir = options.tmpDir ?? path.join(this.dataDir, 'tmp')
    this.bootDir = options.bootDir ?? path.join(this.dataDir, 'boot')
    this.mcpLogsDir = options.mcpLogsDir ?? path.join(this.dataDir, 'mcp-error-logs')
    this.shutdownGraceMs = Math.max(0, options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS)
    this.initialClientTimeoutMs = Math.max(
      0,
      options.initialClientTimeoutMs ?? DEFAULT_INITIAL_CLIENT_TIMEOUT_MS,
    )
    this.idleTimeoutMs =
      options.idleTimeoutMs !== undefined
        ? Math.max(0, options.idleTimeoutMs)
        : Math.max(0, Math.floor((options.idleTimeoutSeconds ?? 120) * 1000))
    this.serverExe = options.serverExe
    this.matlabExe = options.matlabExe

    this.diagnostics = options.diagnostics ?? new DiagnosticRingBuffer()

    const fingerprint = computeCacheFingerprint(options.serverExe, options.serverArgs)
    this.cache = new DiscoveryCache(this.stateDir, fingerprint)

    const processManager: MatlabProcessController =
      options.processManager
      ?? new MatlabProcessManager({
        matlabExe: options.matlabExe,
        bootScript: options.bootScript,
        bootDir: this.bootDir,
        stateDir: this.stateDir,
        tmpDir: this.tmpDir,
        workspace: options.workspace,
        sessionFile: options.sessionFile,
        sessionWaitMs: options.sessionWaitMs,
        env: options.env,
        onDiagnostic: (event, detail) => this.diagnostics.info(event, detail),
      })
    this.processManager = processManager

    this.stateMachine = new MatlabStateMachine({
      processManager,
      tmpDir: this.tmpDir,
      tmpMaxSizeMiB: options.tmpMaxSizeMiB ?? 128,
      stateDir: this.stateDir,
      idleTimeoutMs: this.idleTimeoutMs,
      canIdleStop: () => this.serverInFlight.size === 0,
      onIdleStopped: async () => {
        await this.reclaimOfficialServerIfIdle()
      },
      diagnostics: this.diagnostics,
    })

    this.officialServer = new OfficialServerManager({
      serverExe: options.serverExe,
      serverArgs: options.serverArgs,
      workspace: options.workspace,
      tmpDir: this.tmpDir,
      mcpLogsDir: this.mcpLogsDir,
      env: options.env,
      initTimeoutMs: options.initTimeoutMs,
      onMessage: line => this.handleOfficialServerLine(line),
      onExit: (code, signal, serverGen, expectedStop, exitInfo) =>
        this.handleOfficialServerExit(code, signal, serverGen, expectedStop, exitInfo),
      onSyntheticInitResult: (protocol, result) => {
        this.recordNegotiatedInit(result, protocol)
      },
      onDiagnostic: (event, detail) => this.diagnostics.info(event, detail),
    })

    this.closed = new Promise<void>(resolve => {
      this.resolveClosed = resolve
    })
  }

  get sessionCount(): number {
    return this.sessions.size
  }

  get matlabState(): MatlabState {
    return this.stateMachine.state
  }

  get isOfficialServerRunning(): boolean {
    return this.officialServer.isRunning
  }

  get inFlightCount(): number {
    return this.serverInFlight.size
  }

  /**
   * Prepare directories and begin listening on the Named Pipe.
   * Rejects with the underlying error (including `EADDRINUSE`) if bind fails.
   */
  async start(): Promise<void> {
    mkdirSync(this.dataDir, { recursive: true })
    mkdirSync(this.stateDir, { recursive: true })
    mkdirSync(this.tmpDir, { recursive: true })
    mkdirSync(this.bootDir, { recursive: true })
    removeLegacyLogs(this.dataDir)

    const server = net.createServer({ allowHalfOpen: true }, socket => {
      this.handleConnection(socket)
    })

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen({ path: this.pipeName, exclusive: true })
    })

    server.on('error', err => {
      this.diagnostics.error('daemon.pipe_server_error', { message: err.message })
    })

    this.server = server
    this.diagnostics.info('daemon.listening', { pipeName: this.pipeName })

    if (this.initialClientTimeoutMs > 0 && this.sessions.size === 0) {
      this.initialClientTimer = setTimeout(() => {
        this.initialClientTimer = null
        if (this.sessions.size === 0 && !this.shuttingDown) {
          void this.shutdown('initial-client-timeout')
        }
      }, this.initialClientTimeoutMs)
    }

    if (this.idleTimeoutMs > 0) {
      const intervalMs = Math.min(500, Math.max(50, Math.floor(this.idleTimeoutMs / 4)))
      this.officialIdleTimer = setInterval(() => {
        if (
          !this.shuttingDown
          && this.officialServer.isRunning
          && this.stateMachine.state === 'IDLE'
          && this.serverInFlight.size === 0
          && this.stateMachine.inFlightCount === 0
          && Date.now() - this.stateMachine.lastActivity >= this.idleTimeoutMs
        ) {
          void this.reclaimOfficialServerIfIdle()
        }
      }, intervalMs)
      this.officialIdleTimer.unref?.()
    }
  }

  /**
   * Synchronously force-kill managed child processes during fatal crashes.
   */
  forceCleanupSync(): void {
    this.officialServer.forceKillSync()
    const maybeForceKill = this.processManager as Partial<{ forceKillOwnedSync: () => void }>
    if (typeof maybeForceKill.forceKillOwnedSync === 'function') {
      maybeForceKill.forceKillOwnedSync()
    }
  }

  /**
   * Single-flight graceful shutdown of the daemon, MATLAB, official server,
   * and Named Pipe listener.
   */
  async shutdown(reason = 'shutdown'): Promise<void> {
    if (this.shutdownPromise) {
      return await this.shutdownPromise
    }

    this.shuttingDown = true
    this.cancelShutdownTimer()
    this.cancelInitialClientTimer()
    if (this.officialIdleTimer !== null) {
      clearInterval(this.officialIdleTimer)
      this.officialIdleTimer = null
    }

    this.diagnostics.info('daemon.shutting_down', { reason })

    this.shutdownPromise = (async () => {
      try {
        this.stateMachine.dispose()

        for (const session of this.sessions.values()) {
          try {
            session.socket.destroy()
          } catch {
            // Ignore socket destroy errors.
          }
        }
        this.sessions.clear()
        this.upstreamPending.clear()
        this.clientToUpstream.clear()
        this.reversePending.clear()
        this.serverInFlight.clear()
        this.stateMachine.clearInFlight()
        this.releaseDirectInitLock()

        const srv = this.server
        this.server = null
        if (srv) {
          await new Promise<void>(resolve => {
            srv.close(() => resolve())
          })
        }

        await this.stateMachine.stop(reason)
        await this.officialServer.stop()
      } finally {
        this.resolveClosed()
      }
    })()

    return await this.shutdownPromise
  }

  private handleConnection(socket: net.Socket): void {
    if (this.shuttingDown) {
      socket.destroy()
      return
    }

    this.cancelShutdownTimer()
    this.cancelInitialClientTimer()
    const sessionId = `c${this.nextSessionSeq++}`
    const session: ClientSession = {
      id: sessionId,
      socket,
      framer: new LineFramer(
        line => {
          this.handleClientLine(session, line)
        },
        {
          onOverflow: droppedBytes => {
            this.diagnostics.warn('daemon.client_line_overflow', { sessionId, droppedBytes })
          },
        },
      ),
      activeUpstreamIds: new Set<number>(),
      halfClosed: false,
      pendingLocalTasks: 0,
    }

    this.sessions.set(sessionId, session)
    this.lastActiveSessionId = sessionId
    this.diagnostics.info('daemon.client_connected', {
      sessionId,
      sessions: this.sessions.size,
    })

    socket.on('data', (chunk: Buffer) => {
      session.framer.push(chunk)
    })

    socket.on('end', () => {
      session.framer.flush()
      session.halfClosed = true
      this.maybeEndHalfClosedSession(session)
    })

    socket.on('error', () => {
      // Swallowed; `close` handles cleanup.
    })

    socket.on('close', () => {
      this.handleDisconnect(session)
    })
  }

  private handleDisconnect(session: ClientSession): void {
    if (!this.sessions.delete(session.id)) {
      return
    }

    for (const upstreamId of Array.from(session.activeUpstreamIds)) {
      if (this.directInitUpstreamId === upstreamId) {
        // Keep the in-flight upstream `initialize` alive in detached mode so
        // waiting concurrent sessions still receive the negotiated result
        // instead of deadlocking.
        const pending = this.upstreamPending.get(upstreamId)
        if (pending) {
          pending.detached = true
          this.removeClientKey(pending.clientKey, upstreamId)
          session.activeUpstreamIds.delete(upstreamId)
          continue
        }
      }
      const pending = this.finishPending(upstreamId)
      if (pending && this.officialServer.isRunning) {
        this.officialServer.send(
          serializeJsonRpcLine({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: upstreamId, reason: 'client-disconnected' },
          }),
        )
      }
    }

    for (const [reverseId, entry] of Array.from(this.reversePending.entries())) {
      if (entry.sessionId !== session.id) continue
      this.reversePending.delete(reverseId)
      if (this.officialServer.isRunning && this.officialServer.generation === entry.serverGen) {
        this.officialServer.send(
          serializeJsonRpcLine({
            jsonrpc: '2.0',
            id: entry.serverId,
            error: {
              code: -32603,
              message: 'Target MCP client disconnected before responding',
            },
          }),
        )
      }
    }

    if (this.lastActiveSessionId === session.id) {
      const next = this.sessions.keys().next()
      this.lastActiveSessionId = next.done ? null : next.value
    }

    this.diagnostics.info('daemon.client_disconnected', {
      sessionId: session.id,
      sessions: this.sessions.size,
    })

    if (this.sessions.size === 0 && !this.shuttingDown) {
      this.scheduleShutdownIfEmpty()
    }
  }

  private scheduleShutdownIfEmpty(): void {
    this.cancelShutdownTimer()
    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null
      if (this.sessions.size === 0 && !this.shuttingDown) {
        void this.shutdown('all-clients-disconnected')
      }
    }, this.shutdownGraceMs)
  }

  private cancelShutdownTimer(): void {
    if (this.shutdownTimer !== null) {
      clearTimeout(this.shutdownTimer)
      this.shutdownTimer = null
    }
  }

  private cancelInitialClientTimer(): void {
    if (this.initialClientTimer !== null) {
      clearTimeout(this.initialClientTimer)
      this.initialClientTimer = null
    }
  }

  private maybeEndHalfClosedSession(session: ClientSession): void {
    if (
      session.halfClosed
      && session.activeUpstreamIds.size === 0
      && session.pendingLocalTasks === 0
      && !session.socket.destroyed
    ) {
      try {
        session.socket.end()
      } catch {
        // Ignore.
      }
    }
  }

  private handleClientLine(session: ClientSession, rawLine: Buffer): void {
    const meta = inspectMessageMetadata(rawLine)
    if (!meta) return
    this.lastActiveSessionId = session.id

    // Client response to a server-initiated request (no method, has id).
    if (!meta.hasMethod && meta.hasId) {
      if (typeof meta.id === 'string') {
        const reverse = this.reversePending.get(meta.id)
        if (reverse) {
          if (reverse.sessionId !== session.id) return
          this.reversePending.delete(meta.id)
          if (this.officialServer.isRunning && this.officialServer.generation === reverse.serverGen) {
            const restored = rewriteMessageId(rawLine, meta, reverse.serverId)
            this.officialServer.send(restored)
          }
          return
        }
        if (meta.id.startsWith(REVERSE_REQ_PREFIX)) {
          // Stale or unknown daemon-allocated reverse request id.
          return
        }
      }
      if (this.officialServer.isRunning) {
        this.officialServer.send(rawLine)
      }
      return
    }

    if (!meta.hasMethod || !meta.method) return

    // Notification (no id)
    if (!meta.hasId || meta.id === undefined) {
      this.handleClientNotification(session, meta.method, rawLine)
      return
    }

    // Request (has method and id)
    this.handleClientRequest(session, meta, rawLine)
  }

  private handleClientNotification(
    session: ClientSession,
    method: string,
    rawLine: Buffer,
  ): void {
    if (method === 'notifications/initialized') {
      if (this.officialServer.hasSentInitializedNotification) {
        return
      }
      if (this.officialServer.isRunning && this.officialServer.isInitialized) {
        this.officialServer.send(rawLine)
        this.officialServer.markInitializedNotificationSent()
        this.pendingInitializedNotification = false
        return
      }
      if (this.directInitInFlight !== null) {
        // Defer until the in-flight direct `initialize` response completes.
        this.pendingInitializedNotification = true
      }
      return
    }

    if (method === 'notifications/cancelled') {
      const decoded = decodeJsonObject(rawLine)
      const params =
        decoded && decoded.params && typeof decoded.params === 'object' && !Array.isArray(decoded.params)
          ? (decoded.params as Record<string, unknown>)
          : undefined
      if (!params || !Object.prototype.hasOwnProperty.call(params, 'requestId')) {
        return
      }
      const clientKey = `${session.id}:${jsonRpcIdKey(params.requestId)}`
      const upstreamSet = this.clientToUpstream.get(clientKey)
      if (upstreamSet && upstreamSet.size > 0) {
        for (const upstreamId of Array.from(upstreamSet)) {
          if (this.directInitUpstreamId === upstreamId) {
            const pending = this.upstreamPending.get(upstreamId)
            if (pending) {
              pending.detached = true
              this.removeClientKey(pending.clientKey, upstreamId)
              session.activeUpstreamIds.delete(upstreamId)
              continue
            }
          }
          const pending = this.finishPending(upstreamId)
          if (pending && this.officialServer.isRunning) {
            this.officialServer.send(
              serializeJsonRpcLine({
                jsonrpc: '2.0',
                method: 'notifications/cancelled',
                params: {
                  ...params,
                  requestId: upstreamId,
                },
              }),
            )
          }
        }
        this.maybeEndHalfClosedSession(session)
      }
      return
    }

    if (!this.officialServer.isRunning) {
      return
    }
    this.officialServer.send(rawLine)
  }

  private handleClientRequest(
    session: ClientSession,
    meta: JsonRpcMetadata,
    rawLine: Buffer,
  ): void {
    const method = meta.method!
    const originalId = meta.id!
    this.stateMachine.touchActivity()

    if (method === 'ping' && !this.officialServer.isRunning) {
      this.sendJsonToSession(session, {
        jsonrpc: '2.0',
        id: originalId,
        result: {},
      })
      this.maybeEndHalfClosedSession(session)
      return
    }

    let decodedObj: Record<string, unknown> | null = null
    if (
      (method === 'initialize' || GATEWAY_CACHEABLE_METHODS.has(method))
      && rawLine.length < FULL_JSON_DECODE_LIMIT_BYTES
    ) {
      decodedObj = decodeJsonObject(rawLine)
    }

    if (method === 'initialize') {
      const params =
        decodedObj?.params && typeof decodedObj.params === 'object' && !Array.isArray(decodedObj.params)
          ? (decodedObj.params as Record<string, unknown>)
          : undefined
      const protocol =
        params && typeof params.protocolVersion === 'string' && params.protocolVersion !== ''
          ? params.protocolVersion
          : undefined

      if (params) {
        session.lastInitParams = params
        this.lastInitParams = params
      }
      if (protocol) {
        session.lastInitProtocol = protocol
        this.lastInitProtocol = protocol
      }

      if (!this.officialServer.isRunning) {
        const cached = this.cache.find('initialize', protocol ? { protocol } : {})
        if (cached) {
          const resolvedProtocol = extractResultProtocol(cached.result) ?? protocol ?? this.lastInitProtocol
          if (resolvedProtocol) {
            session.lastInitProtocol = resolvedProtocol
            this.lastInitProtocol = resolvedProtocol
          }
          this.lastInitResult = cached.result
          this.sendJsonToSession(session, {
            jsonrpc: '2.0',
            id: originalId,
            result: cached.result,
          })
          this.maybeEndHalfClosedSession(session)
          return
        }
      }

      if (this.officialServer.isRunning && this.officialServer.isInitialized) {
        const initResult = this.getCachedOrSynthesizedInitResult(protocol)
        const resolvedProtocol = extractResultProtocol(initResult) ?? protocol ?? this.lastInitProtocol
        if (resolvedProtocol) {
          session.lastInitProtocol = resolvedProtocol
          this.lastInitProtocol = resolvedProtocol
        }
        if (protocol && resolvedProtocol && protocol !== resolvedProtocol) {
          this.cache.put({ method: 'initialize', protocol, paramsKey: '{}', result: initResult })
        }
        this.sendJsonToSession(session, {
          jsonrpc: '2.0',
          id: originalId,
          result: initResult,
        })
        this.maybeEndHalfClosedSession(session)
        return
      }

      // If another session's cold `initialize` OR a daemon synthetic initialize
      // is already in flight, wait for it and replay the resulting cached
      // initialize response instead of sending a duplicate `initialize`.
      if (this.directInitInFlight || this.officialServer.isSyntheticInitInFlight) {
        const waitPromise = this.directInitInFlight ?? this.officialServer.waitForSyntheticInitIfInFlight()
        session.pendingLocalTasks += 1
        void waitPromise.finally(() => {
          session.pendingLocalTasks -= 1
          if (!this.sessions.has(session.id)) return
          if (this.officialServer.isInitialized) {
            const initResult = this.getCachedOrSynthesizedInitResult(protocol)
            const resolvedProtocol = this.recordNegotiatedInit(initResult, protocol, session)
            if (resolvedProtocol) {
              session.lastInitProtocol = resolvedProtocol
            }
            this.sendJsonToSession(session, {
              jsonrpc: '2.0',
              id: originalId,
              result: initResult,
            })
            this.maybeEndHalfClosedSession(session)
          } else {
            this.forwardToOfficialServer(session, meta, rawLine, protocol, '{}', protocol)
          }
        })
        return
      }

      const upstreamId = this.forwardToOfficialServer(session, meta, rawLine, protocol, '{}', protocol)
      this.acquireDirectInitLock(upstreamId)
      return
    }

    const protocol = session.lastInitProtocol ?? this.lastInitProtocol
    let paramsKey: string | undefined
    if (GATEWAY_CACHEABLE_METHODS.has(method)) {
      paramsKey = this.cache.paramsKey(decodedObj?.params)
      if (!this.officialServer.isRunning) {
        const cached = this.cache.find(method, {
          ...(protocol ? { protocol } : {}),
          paramsKey,
        })
        if (cached) {
          this.sendJsonToSession(session, {
            jsonrpc: '2.0',
            id: originalId,
            result: cached.result,
          })
          this.maybeEndHalfClosedSession(session)
          return
        }
      }
    }

    this.forwardToOfficialServer(session, meta, rawLine, protocol, paramsKey)
  }

  private forwardToOfficialServer(
    session: ClientSession,
    meta: JsonRpcMetadata,
    rawLine: Buffer,
    protocol?: string,
    paramsKey?: string,
    requestedProtocol?: string,
  ): number {
    const method = meta.method!
    const originalId = meta.id!
    const upstreamId = this.nextUpstreamId++
    const reqKey = String(upstreamId)
    const clientKey = `${session.id}:${jsonRpcIdKey(originalId)}`
    const isMatlabMethod = MATLAB_REQUEST_METHODS.has(method)

    const pending: PendingRequest = {
      upstreamId,
      sessionId: session.id,
      originalId,
      clientKey,
      reqKey,
      method,
      isMatlabMethod,
      sentServerGen: null,
      ...(protocol !== undefined ? { protocol } : {}),
      ...(requestedProtocol !== undefined ? { requestedProtocol } : {}),
      ...(paramsKey !== undefined ? { paramsKey } : {}),
    }

    // Track in-flight synchronously BEFORE any await.
    this.serverInFlight.add(reqKey)
    if (isMatlabMethod) {
      this.stateMachine.beginRequest(reqKey)
    }
    this.upstreamPending.set(upstreamId, pending)
    this.addClientKey(clientKey, upstreamId)
    session.activeUpstreamIds.add(upstreamId)

    void this.dispatchPendingRequest(session, pending, meta, rawLine)
    return upstreamId
  }

  private async dispatchPendingRequest(
    session: ClientSession,
    pending: PendingRequest,
    meta: JsonRpcMetadata,
    rawLine: Buffer,
  ): Promise<void> {
    try {
      if (pending.isMatlabMethod) {
        await this.stateMachine.ensureReady()
      }

      if (!this.upstreamPending.has(pending.upstreamId)) {
        return
      }

      const syntheticInit = pending.method !== 'initialize'
      if (syntheticInit && this.directInitInFlight) {
        await this.directInitInFlight
        if (!this.upstreamPending.has(pending.upstreamId)) {
          return
        }
      }

      await this.officialServer.ensureStarted({
        syntheticInit,
        initParams: session.lastInitParams ?? this.lastInitParams,
        initProtocol: session.lastInitProtocol ?? this.lastInitProtocol,
      })

      if (!this.upstreamPending.has(pending.upstreamId)) {
        return
      }

      if (pending.method === 'initialize' && this.officialServer.isInitialized) {
        this.finishPending(pending.upstreamId)
        if (this.directInitUpstreamId === pending.upstreamId) {
          this.releaseDirectInitLock()
        }
        const initResult = this.getCachedOrSynthesizedInitResult(pending.protocol)
        this.recordNegotiatedInit(initResult, pending.requestedProtocol ?? pending.protocol, session)
        if (!pending.detached && this.sessions.has(session.id)) {
          this.sendJsonToSession(session, {
            jsonrpc: '2.0',
            id: pending.originalId,
            result: initResult,
          })
          this.maybeEndHalfClosedSession(session)
        }
        return
      }

      const rewritten = rewriteMessageId(rawLine, meta, pending.upstreamId)
      const sent = this.officialServer.send(rewritten)
      if (!sent) {
        throw new Error('Official MATLAB MCP server stdin is not writable')
      }
      pending.sentServerGen = this.officialServer.generation
    } catch (error) {
      const removed = this.finishPending(pending.upstreamId)
      if (pending.method === 'initialize' && this.directInitUpstreamId === pending.upstreamId) {
        this.releaseDirectInitLock()
      }
      if (!removed || removed.detached) {
        return
      }

      if (error instanceof MatlabStartupError) {
        flushDiagnosticsToPluginStatus(this.dataDir, {
          reason: error.diagnostic?.code ?? error.reason,
          error: error.diagnostic?.cause ?? error.message,
          state: this.stateMachine.state,
          diagnostics: this.diagnostics.snapshot(),
        })
        this.sendJsonToSession(session, {
          jsonrpc: '2.0',
          id: pending.originalId,
          error: {
            code: -32603,
            message: error.message,
            data: {
              plugin: 'dsh-matlab-lazy-mcp',
              reason: error.reason,
              ...(error.reason === 'matlab-missing' ? { matlabExe: null } : {}),
              ...(error.diagnostic
                ? {
                    diagnosticCode: error.diagnostic.code,
                    ...(error.diagnostic.cause ? { cause: error.diagnostic.cause } : {}),
                    context: error.diagnostic.context,
                    hints: error.diagnostic.hints,
                  }
                : {}),
            },
          },
        })
      } else {
        const message = error instanceof Error ? error.message : String(error)
        const report = classifyOfficialServerFailure({
          code: null,
          signal: null,
          stderrTail: this.officialServer.lastStderrTail,
          errorMessage: message,
          mcpLogsDir: this.mcpLogsDir,
          dataDir: this.dataDir,
          serverExe: this.serverExe,
          matlabExe: this.matlabExe,
          pipeName: this.pipeName,
        })
        this.diagnostics.error('daemon.dispatch_failed', {
          method: pending.method,
          code: report.code,
          message,
        })
        flushDiagnosticsToPluginStatus(this.dataDir, {
          reason: report.code,
          error: report.cause ?? report.summary,
          state: this.stateMachine.state,
          diagnostics: this.diagnostics.snapshot(),
        })
        this.sendJsonToSession(session, {
          jsonrpc: '2.0',
          id: pending.originalId,
          error: {
            code: -32603,
            message: formatAgentDiagnosticMessage(report),
            data: {
              plugin: 'dsh-matlab-lazy-mcp',
              reason: report.code,
              ...(report.cause ? { cause: report.cause } : {}),
              context: report.context,
              hints: report.hints,
            },
          },
        })
      }
      this.maybeEndHalfClosedSession(session)
    }
  }

  private handleOfficialServerLine(rawLine: Buffer): void {
    const meta = inspectMessageMetadata(rawLine)
    if (!meta) return

    // Response from official server (has numeric upstream id, no method).
    if (meta.hasId && !meta.hasMethod && typeof meta.id === 'number') {
      const pending = this.finishPending(meta.id)
      if (!pending) return

      this.stateMachine.touchActivity()

      if (
        meta.hasResult
        && GATEWAY_CACHEABLE_METHODS.has(pending.method)
        && rawLine.length < FULL_JSON_DECODE_LIMIT_BYTES
      ) {
        const decoded = decodeJsonObject(rawLine)
        if (decoded && Object.prototype.hasOwnProperty.call(decoded, 'result')) {
          const result = decoded.result
          if (pending.method === 'initialize') {
            this.officialServer.markInitialized()
            const originatingSession = pending.detached ? undefined : this.sessions.get(pending.sessionId)
            this.recordNegotiatedInit(
              result,
              pending.requestedProtocol ?? pending.protocol,
              originatingSession,
            )
            if (this.pendingInitializedNotification && !this.officialServer.hasSentInitializedNotification) {
              this.pendingInitializedNotification = false
              this.officialServer.send(
                serializeJsonRpcLine({
                  jsonrpc: '2.0',
                  method: 'notifications/initialized',
                }),
              )
              this.officialServer.markInitializedNotificationSent()
            }
            if (this.directInitUpstreamId === pending.upstreamId) {
              this.releaseDirectInitLock()
            }
          } else {
            this.cache.put({
              method: pending.method,
              protocol: pending.protocol ?? this.lastInitProtocol,
              paramsKey: pending.paramsKey ?? '{}',
              result,
            })
          }
        }
      } else if (pending.method === 'initialize' && this.directInitUpstreamId === pending.upstreamId) {
        this.releaseDirectInitLock()
      }

      if (!pending.detached) {
        const session = this.sessions.get(pending.sessionId)
        if (session) {
          const restored = rewriteMessageId(rawLine, meta, pending.originalId)
          this.sendRawLineToSession(session, restored)
          this.maybeEndHalfClosedSession(session)
        }
      }
      return
    }

    // Server-initiated request (has method and id).
    if (meta.hasMethod && meta.method && meta.hasId && meta.id !== undefined) {
      if (meta.method === 'ping') {
        this.officialServer.send(
          serializeJsonRpcLine({
            jsonrpc: '2.0',
            id: meta.id,
            result: {},
          }),
        )
        return
      }

      const targetSession =
        (this.lastActiveSessionId ? this.sessions.get(this.lastActiveSessionId) : undefined)
        ?? this.sessions.values().next().value
      if (!targetSession) {
        this.officialServer.send(
          serializeJsonRpcLine({
            jsonrpc: '2.0',
            id: meta.id,
            error: {
              code: -32601,
              message: 'No connected MCP client session available to handle server request',
            },
          }),
        )
        return
      }

      const reverseId = `${REVERSE_REQ_PREFIX}${this.nextReverseReqSeq++}`
      this.reversePending.set(reverseId, {
        reverseId,
        serverId: meta.id,
        sessionId: targetSession.id,
        serverGen: this.officialServer.generation,
      })
      const rewritten = rewriteMessageId(rawLine, meta, reverseId)
      this.sendRawLineToSession(targetSession, rewritten)
      return
    }

    // Server-initiated notification -> broadcast to all connected sessions.
    if (meta.hasMethod && !meta.hasId) {
      for (const session of this.sessions.values()) {
        this.sendRawLineToSession(session, rawLine)
      }
    }
  }

  private handleOfficialServerExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    exitedGen: number,
    expectedStop: boolean,
    exitInfo?: OfficialServerExitInfo,
  ): void {
    if (this.directInitUpstreamId !== null) {
      const initPending = this.upstreamPending.get(this.directInitUpstreamId)
      if (!initPending || initPending.sentServerGen === exitedGen) {
        this.releaseDirectInitLock()
      }
    }

    for (const [reverseId, entry] of Array.from(this.reversePending.entries())) {
      if (entry.serverGen === exitedGen) {
        this.reversePending.delete(reverseId)
      }
    }

    const report = classifyOfficialServerFailure({
      code,
      signal,
      expectedStop,
      stderrTail: exitInfo?.stderrTail ?? this.officialServer.lastStderrTail,
      logTail: exitInfo?.logTail ?? null,
      mcpLogsDir: this.mcpLogsDir,
      dataDir: this.dataDir,
      serverExe: this.serverExe,
      matlabExe: this.matlabExe,
      pipeName: this.pipeName,
    })

    if (!expectedStop) {
      flushDiagnosticsToPluginStatus(this.dataDir, {
        reason: report.code,
        error: report.cause ?? report.summary,
        state: this.stateMachine.state,
        diagnostics: this.diagnostics.snapshot(),
      })
    }

    const pendingList = Array.from(this.upstreamPending.values())
    for (const pending of pendingList) {
      // Generation isolation: never fail requests that were queued for or sent
      // to a newer official-server generation.
      if (pending.sentServerGen !== exitedGen) {
        continue
      }
      this.finishPending(pending.upstreamId)
      if (pending.detached) continue
      const session = this.sessions.get(pending.sessionId)
      if (session) {
        this.sendJsonToSession(session, {
          jsonrpc: '2.0',
          id: pending.originalId,
          error: {
            code: -32603,
            message: expectedStop
              ? 'Official MATLAB MCP server stopped while idle'
              : formatAgentDiagnosticMessage(report),
            data: {
              plugin: 'dsh-matlab-lazy-mcp',
              reason: report.code,
              ...(report.cause ? { cause: report.cause } : {}),
              context: report.context,
              hints: report.hints,
            },
          },
        })
        this.maybeEndHalfClosedSession(session)
      }
    }
  }

  private addClientKey(clientKey: string, upstreamId: number): void {
    let set = this.clientToUpstream.get(clientKey)
    if (!set) {
      set = new Set<number>()
      this.clientToUpstream.set(clientKey, set)
    }
    set.add(upstreamId)
  }

  private removeClientKey(clientKey: string, upstreamId: number): void {
    const set = this.clientToUpstream.get(clientKey)
    if (!set) return
    set.delete(upstreamId)
    if (set.size === 0) {
      this.clientToUpstream.delete(clientKey)
    }
  }

  private finishPending(upstreamId: number): PendingRequest | undefined {
    const pending = this.upstreamPending.get(upstreamId)
    if (!pending) return undefined

    this.upstreamPending.delete(upstreamId)
    this.removeClientKey(pending.clientKey, upstreamId)
    this.serverInFlight.delete(pending.reqKey)
    if (pending.isMatlabMethod) {
      this.stateMachine.endRequest(pending.reqKey)
    } else {
      this.stateMachine.touchActivity()
    }
    const session = this.sessions.get(pending.sessionId)
    session?.activeUpstreamIds.delete(upstreamId)
    return pending
  }

  private recordNegotiatedInit(
    result: unknown,
    requestedProtocol?: string,
    session?: ClientSession,
  ): string {
    const resolvedProtocol =
      extractResultProtocol(result)
      ?? requestedProtocol
      ?? this.lastInitProtocol
      ?? '2024-11-05'
    this.lastInitProtocol = resolvedProtocol
    this.lastInitResult = result
    if (session) {
      session.lastInitProtocol = resolvedProtocol
    }
    const entries = [
      {
        method: 'initialize',
        protocol: resolvedProtocol,
        paramsKey: '{}',
        result,
      },
    ]
    const requested = requestedProtocol ?? extractResultProtocol(this.lastInitParams)
    if (requested && requested !== resolvedProtocol) {
      entries.push({
        method: 'initialize',
        protocol: requested,
        paramsKey: '{}',
        result,
      })
    }
    this.cache.putMany(entries)
    return resolvedProtocol
  }

  private async reclaimOfficialServerIfIdle(): Promise<void> {
    if (this.shuttingDown) return
    if (this.serverInFlight.size > 0 || this.stateMachine.inFlightCount > 0) return
    if (!this.officialServer.isRunning) return
    const protocol = this.lastInitProtocol ?? ''
    if (!this.cache.hasCore(protocol)) return

    this.diagnostics.info('official_server.idle_reclaim', { protocol })
    await this.officialServer.stop()
  }

  private getCachedOrSynthesizedInitResult(protocol?: string): unknown {
    const cached =
      this.cache.find('initialize', protocol ? { protocol } : {})
      ?? this.cache.find('initialize')
    if (cached) return cached.result
    if (this.lastInitResult !== undefined) return this.lastInitResult
    return {
      protocolVersion: protocol ?? this.lastInitProtocol ?? '2024-11-05',
      capabilities: {},
      serverInfo: {
        name: 'matlab-mcp-server',
        version: '1.0.0',
      },
    }
  }

  private acquireDirectInitLock(upstreamId: number): void {
    this.directInitUpstreamId = upstreamId
    if (this.directInitInFlight) return
    this.directInitInFlight = new Promise<void>(resolve => {
      this.resolveDirectInit = resolve
    })
  }

  private releaseDirectInitLock(): void {
    this.directInitUpstreamId = null
    this.pendingInitializedNotification = false
    const resolve = this.resolveDirectInit
    this.resolveDirectInit = null
    this.directInitInFlight = null
    resolve?.()
  }

  private sendJsonToSession(session: ClientSession, payload: unknown): void {
    if (session.socket.destroyed || !session.socket.writable) return
    try {
      session.socket.write(serializeJsonRpcLine(payload))
    } catch {
      // Ignore broken pipe on disconnecting client.
    }
  }

  private sendRawLineToSession(session: ClientSession, line: Buffer): void {
    if (session.socket.destroyed || !session.socket.writable) return
    try {
      const needsNewline = line.length === 0 || line[line.length - 1] !== 0x0a
      const payload = needsNewline ? Buffer.concat([line, NEWLINE_BUF]) : line
      session.socket.write(payload)
    } catch {
      // Ignore broken pipe on disconnecting client.
    }
  }
}
