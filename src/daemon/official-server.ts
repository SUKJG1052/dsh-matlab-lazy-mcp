import type { ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { removeEphemeralLogs } from '../matlab/cleanup.js'
import { killProcessTree, killProcessTreeAsync, spawnExecutable } from '../matlab/process.js'
import {
  decodeJsonObject,
  inspectMessageMetadata,
  LineFramer,
  serializeJsonRpcLine,
} from '../protocol/jsonrpc-framer.js'
import { readPackageVersion, sleep } from '../utils/atomic-fs.js'
import { readRecentErrorLogTail } from '../utils/diagnostics.js'

export const SYNTHETIC_INIT_ID = '__dsh_matlab_daemon_init__'
export const DEFAULT_OFFICIAL_INIT_TIMEOUT_MS = 120_000
export const OFFICIAL_STOP_GRACEFUL_MS = 8_000
export const OFFICIAL_STOP_KILL_MS = 3_000
export const MAX_STDERR_TAIL_CHARS = 4_096

export interface OfficialServerExitInfo {
  stderrTail: string
  logTail: string | null
}

const NEWLINE_BUF = Buffer.from('\n', 'utf8')
const DAEMON_CLIENT_VERSION = readPackageVersion()

export interface OfficialServerManagerOptions {
  serverExe: string
  serverArgs: string[]
  workspace: string
  tmpDir: string
  mcpLogsDir: string
  env?: NodeJS.ProcessEnv
  initTimeoutMs?: number
  stopGracefulMs?: number
  stopKillMs?: number
  onMessage?: (rawLine: Buffer) => void
  onExit?: (
    code: number | null,
    signal: NodeJS.Signals | null,
    serverGen: number,
    expectedStop: boolean,
    info?: OfficialServerExitInfo,
  ) => void
  onSyntheticInitResult?: (protocol: string, result: unknown) => void
  onDiagnostic?: (event: string, detail?: Record<string, unknown>) => void
}

export interface EnsureOfficialServerOptions {
  syntheticInit: boolean
  initParams?: Record<string, unknown>
  initProtocol?: string
}

interface PendingSyntheticInit {
  protocol: string
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/**
 * Manages the bundled official `matlab-mcp-server.exe` child process inside the
 * singleton Daemon. Supports direct client `initialize` as well as transparent
 * synthetic initialization when waking from a cached discovery state.
 */
export class OfficialServerManager {
  private readonly serverExe: string
  private readonly serverArgs: string[]
  private readonly workspace: string
  private readonly tmpDir: string
  private readonly mcpLogsDir: string
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly initTimeoutMs: number
  private readonly stopGracefulMs: number
  private readonly stopKillMs: number
  private onMessageCb?: (rawLine: Buffer) => void
  private onExitCb?: (
    code: number | null,
    signal: NodeJS.Signals | null,
    serverGen: number,
    expectedStop: boolean,
    info?: OfficialServerExitInfo,
  ) => void
  private onSyntheticInitResultCb?: (protocol: string, result: unknown) => void
  private readonly onDiagnostic?: (event: string, detail?: Record<string, unknown>) => void

  private child: ChildProcess | null = null
  private serverGeneration = 0
  private expectedStopGeneration: number | null = null
  private stderrTail = ''
  private _initialized = false
  private _initializedNotificationSent = false
  private startPromise: Promise<void> | null = null
  private syntheticInitPromise: Promise<void> | null = null
  private stopPromise: Promise<void> | null = null
  private pendingSyntheticInit: PendingSyntheticInit | null = null

  constructor(options: OfficialServerManagerOptions) {
    this.serverExe = options.serverExe
    this.serverArgs = options.serverArgs
    this.workspace = options.workspace
    this.tmpDir = options.tmpDir
    this.mcpLogsDir = options.mcpLogsDir
    this.baseEnv = options.env ?? process.env
    this.initTimeoutMs = options.initTimeoutMs ?? DEFAULT_OFFICIAL_INIT_TIMEOUT_MS
    this.stopGracefulMs = options.stopGracefulMs ?? OFFICIAL_STOP_GRACEFUL_MS
    this.stopKillMs = options.stopKillMs ?? OFFICIAL_STOP_KILL_MS
    this.onMessageCb = options.onMessage
    this.onExitCb = options.onExit
    this.onSyntheticInitResultCb = options.onSyntheticInitResult
    this.onDiagnostic = options.onDiagnostic
  }

  setHandlers(handlers: {
    onMessage?: (rawLine: Buffer) => void
    onExit?: (
      code: number | null,
      signal: NodeJS.Signals | null,
      serverGen: number,
      expectedStop: boolean,
      info?: OfficialServerExitInfo,
    ) => void
    onSyntheticInitResult?: (protocol: string, result: unknown) => void
  }): void {
    if (handlers.onMessage !== undefined) this.onMessageCb = handlers.onMessage
    if (handlers.onExit !== undefined) this.onExitCb = handlers.onExit
    if (handlers.onSyntheticInitResult !== undefined) {
      this.onSyntheticInitResultCb = handlers.onSyntheticInitResult
    }
  }

  get generation(): number {
    return this.serverGeneration
  }

  get lastStderrTail(): string {
    return this.stderrTail.trim()
  }

  get isSyntheticInitInFlight(): boolean {
    return this.syntheticInitPromise !== null
  }

  async waitForSyntheticInitIfInFlight(): Promise<void> {
    if (!this.syntheticInitPromise) return
    try {
      await this.syntheticInitPromise
    } catch {
      // Callers inspect `this.isInitialized` after awaiting.
    }
  }

  get isRunning(): boolean {
    return (
      this.stopPromise === null
      && this.child !== null
      && this.child.exitCode === null
      && !this.child.killed
    )
  }

  get isInitialized(): boolean {
    return this.isRunning && this._initialized
  }

  get hasSentInitializedNotification(): boolean {
    return this.isRunning && this._initializedNotificationSent
  }

  markInitialized(): void {
    if (this.isRunning) {
      this._initialized = true
    }
  }

  markInitializedNotificationSent(): void {
    if (this.isRunning) {
      this._initialized = true
      this._initializedNotificationSent = true
    }
  }

  /**
   * Ensure the official server process is running (single-flight).
   * When `syntheticInit` is true and the process has not yet been initialized,
   * performs the internal `initialize` + `notifications/initialized` handshake
   * before resolving.
   */
  async ensureStarted(options: EnsureOfficialServerOptions): Promise<void> {
    if (this.stopPromise) {
      await this.stopPromise
    }

    if (!this.isRunning) {
      if (!this.startPromise) {
        const spawnTask = this.spawnServer().finally(() => {
          if (this.startPromise === spawnTask) {
            this.startPromise = null
          }
        })
        this.startPromise = spawnTask
      }
      await this.startPromise
    }

    if (options.syntheticInit && !this._initialized) {
      if (!this.syntheticInitPromise) {
        const initTask = this.performSyntheticInit(options).finally(() => {
          if (this.syntheticInitPromise === initTask) {
            this.syntheticInitPromise = null
          }
        })
        this.syntheticInitPromise = initTask
      }
      await this.syntheticInitPromise
    }
  }

  /**
   * Write one raw JSON-RPC line to the official server's stdin.
   * Appends `\n` if not already newline-terminated.
   */
  send(rawLineWithOrWithoutNewline: Buffer): boolean {
    const child = this.child
    if (!this.isRunning || !child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false
    }
    try {
      const needsNewline =
        rawLineWithOrWithoutNewline.length === 0
        || rawLineWithOrWithoutNewline[rawLineWithOrWithoutNewline.length - 1] !== 0x0a
      const payload = needsNewline
        ? Buffer.concat([rawLineWithOrWithoutNewline, NEWLINE_BUF])
        : rawLineWithOrWithoutNewline
      child.stdin.write(payload)
      return true
    } catch {
      return false
    }
  }

  /**
   * Gracefully stop the official server (close stdin -> wait 8s -> kill -> wait 3s -> taskkill)
   * and clean up ephemeral error logs.
   */
  async stop(): Promise<void> {
    if (this.stopPromise) {
      return await this.stopPromise
    }

    const stopTask = this.runStop().finally(() => {
      if (this.stopPromise === stopTask) {
        this.stopPromise = null
      }
    })

    this.stopPromise = stopTask
    return await stopTask
  }

  /**
   * Synchronously force-kill the official server process during fatal daemon crashes.
   */
  forceKillSync(): void {
    const pid = this.child?.pid
    if (pid) {
      killProcessTree(pid, 5_000)
    }
    this.child = null
    this._initialized = false
    this._initializedNotificationSent = false
  }

  private async runStop(): Promise<void> {
    this.expectedStopGeneration = this.serverGeneration
    if (this.pendingSyntheticInit) {
      const pending = this.pendingSyntheticInit
      this.pendingSyntheticInit = null
      clearTimeout(pending.timer)
      pending.reject(new Error('Official MATLAB MCP server stopped during initialization'))
    }

    const child = this.child
    if (child && child.exitCode === null) {
      const exited = new Promise<void>(resolve => {
        child.once('exit', () => resolve())
      })

      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end()
        }
      } catch {
        // Ignore broken pipe.
      }

      const graceful = await Promise.race([
        exited.then(() => true),
        sleep(this.stopGracefulMs).then(() => false),
      ])

      if (!graceful && child.exitCode === null) {
        try {
          child.kill()
        } catch {
          // Ignore kill errors.
        }
        const killed = await Promise.race([
          exited.then(() => true),
          sleep(this.stopKillMs).then(() => false),
        ])
        if (!killed && child.exitCode === null && child.pid) {
          await killProcessTreeAsync(child.pid)
          await Promise.race([exited, sleep(2_000)])
        }
      }
    }

    this.child = null
    this._initialized = false
    this._initializedNotificationSent = false
    await removeEphemeralLogs(this.mcpLogsDir)
  }

  private async spawnServer(): Promise<void> {
    await removeEphemeralLogs(this.mcpLogsDir)
    mkdirSync(this.mcpLogsDir, { recursive: true })
    mkdirSync(this.tmpDir, { recursive: true })
    mkdirSync(this.workspace, { recursive: true })

    const childEnv: NodeJS.ProcessEnv = {
      ...this.baseEnv,
      TEMP: this.tmpDir,
      TMP: this.tmpDir,
      WINDIR: this.baseEnv.WINDIR ?? this.baseEnv.SystemRoot ?? 'C:\\Windows',
    }

    const child = spawnExecutable(this.serverExe, this.serverArgs, {
      cwd: this.workspace,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    this.serverGeneration += 1
    const myGen = this.serverGeneration
    this.stderrTail = ''
    this.child = child
    this._initialized = false
    this._initializedNotificationSent = false
    this.onDiagnostic?.('official_server.spawned', { pid: child.pid, gen: myGen })

    const framer = new LineFramer(
      line => {
        this.handleStdoutLine(line)
      },
      {
        onOverflow: droppedBytes => {
          this.onDiagnostic?.('official_server.line_overflow', { droppedBytes, gen: myGen })
        },
      },
    )

    child.stdin?.on('error', () => {
      // Ignore EPIPE / ERR_STREAM_DESTROYED during shutdown.
    })

    child.stderr?.on('error', () => {
      // Ignore stderr stream errors during shutdown.
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail += chunk.toString('utf8')
      if (this.stderrTail.length > MAX_STDERR_TAIL_CHARS) {
        this.stderrTail = this.stderrTail.slice(this.stderrTail.length - MAX_STDERR_TAIL_CHARS)
      }
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      framer.push(chunk)
    })
    child.stdout?.on('end', () => {
      framer.flush()
    })

    let spawnResolved = false
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => {
        spawnResolved = true
        resolve()
      })
      child.once('error', error => {
        if (this.child === child) {
          this.child = null
          this._initialized = false
          this._initializedNotificationSent = false
        }
        this.rejectSyntheticInit(error)
        if (!spawnResolved) {
          spawnResolved = true
          reject(error)
        }
      })
      child.once('exit', (code, signal) => {
        framer.flush()
        if (this.child === child) {
          this.child = null
          this._initialized = false
          this._initializedNotificationSent = false
        }
        const expectedStop = this.expectedStopGeneration === myGen
        const stderrSnapshot = this.stderrTail.trim()
        const logTail = expectedStop ? null : readRecentErrorLogTail(this.mcpLogsDir)
        this.onDiagnostic?.('official_server.exited', {
          pid: child.pid,
          code,
          signal,
          gen: myGen,
          expectedStop,
          ...(stderrSnapshot ? { stderrTail: stderrSnapshot.slice(-512) } : {}),
        })
        const stderrSuffix = stderrSnapshot ? `: ${stderrSnapshot}` : ''
        this.rejectSyntheticInit(
          new Error(
            `Official MATLAB MCP server exited before initialization (code=${code}, signal=${signal})${stderrSuffix}`,
          ),
        )
        if (!spawnResolved) {
          spawnResolved = true
          reject(
            new Error(
              `Official MATLAB MCP server exited immediately (code=${code}, signal=${signal})${stderrSuffix}`,
            ),
          )
        }
        this.onExitCb?.(code, signal, myGen, expectedStop, {
          stderrTail: stderrSnapshot,
          logTail,
        })
      })
    })
  }

  private async performSyntheticInit(options: EnsureOfficialServerOptions): Promise<void> {
    if (!this.isRunning) {
      throw new Error('Official MATLAB MCP server is not running')
    }
    if (this._initialized) {
      return
    }

    const initParams: Record<string, unknown> = options.initParams
      ? { ...options.initParams }
      : {
          protocolVersion: options.initProtocol || '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'dsh-matlab-lazy-mcp-daemon', version: DAEMON_CLIENT_VERSION },
        }

    const protocol =
      typeof initParams.protocolVersion === 'string' && initParams.protocolVersion !== ''
        ? initParams.protocolVersion
        : options.initProtocol || '2024-11-05'

    const initRequest = serializeJsonRpcLine({
      jsonrpc: '2.0',
      id: SYNTHETIC_INIT_ID,
      method: 'initialize',
      params: initParams,
    })

    const result = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingSyntheticInit?.timer === timer) {
          this.pendingSyntheticInit = null
        }
        const stderrSnapshot = this.stderrTail.trim()
        reject(
          new Error(
            `Timed out waiting for official MATLAB MCP server synthetic initialize after ${this.initTimeoutMs}ms`
              + (stderrSnapshot ? `: ${stderrSnapshot}` : ''),
          ),
        )
      }, this.initTimeoutMs)
      timer.unref?.()

      this.pendingSyntheticInit = {
        protocol,
        resolve,
        reject,
        timer,
      }

      if (!this.send(initRequest)) {
        clearTimeout(timer)
        this.pendingSyntheticInit = null
        reject(new Error('Failed to write synthetic initialize to official MATLAB MCP server'))
      }
    })

    const resolvedProtocol =
      result && typeof result === 'object' && typeof (result as Record<string, unknown>).protocolVersion === 'string'
        ? ((result as Record<string, unknown>).protocolVersion as string)
        : protocol

    this.onSyntheticInitResultCb?.(resolvedProtocol, result)

    const initializedNotification = serializeJsonRpcLine({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    this.send(initializedNotification)
    this._initialized = true
    this._initializedNotificationSent = true
    this.onDiagnostic?.('official_server.synthetic_initialized', { protocol: resolvedProtocol })
  }

  private handleStdoutLine(line: Buffer): void {
    if (this.pendingSyntheticInit) {
      const meta = inspectMessageMetadata(line)
      if (meta && meta.hasId && !meta.hasMethod && meta.id === SYNTHETIC_INIT_ID) {
        const pending = this.pendingSyntheticInit
        this.pendingSyntheticInit = null
        clearTimeout(pending.timer)

        const decoded = decodeJsonObject(line)
        if (decoded && Object.prototype.hasOwnProperty.call(decoded, 'error')) {
          const errObj = decoded.error as Record<string, unknown> | undefined
          const msg =
            errObj && typeof errObj.message === 'string'
              ? errObj.message
              : 'Official MATLAB MCP server returned error to synthetic initialize'
          pending.reject(new Error(msg))
          return
        }
        pending.resolve(decoded?.result ?? {})
        return
      }
    }

    this.onMessageCb?.(line)
  }

  private rejectSyntheticInit(error: Error): void {
    if (!this.pendingSyntheticInit) return
    const pending = this.pendingSyntheticInit
    this.pendingSyntheticInit = null
    clearTimeout(pending.timer)
    pending.reject(error)
  }
}
