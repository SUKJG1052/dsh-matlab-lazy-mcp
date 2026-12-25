import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { cleanupTmpIfNeeded } from '../matlab/cleanup.js'
import type { MatlabProcessManager } from '../matlab/process.js'

export type MatlabState = 'IDLE' | 'STARTING' | 'RUNNING' | 'STOPPING'

export type DiagnosticLevel = 'info' | 'warn' | 'error'

export interface DiagnosticEntry {
  time: string
  level: DiagnosticLevel
  event: string
  detail?: Record<string, unknown>
}

export const DEFAULT_RING_BUFFER_CAPACITY = 200
export const DEFAULT_HEALTH_CHECK_TTL_MS = 3_000

/**
 * Fixed-capacity in-memory ring buffer for daemon diagnostics.
 * Keeps disk free of unbounded log files while preserving recent context
 * for error reporting.
 */
export class DiagnosticRingBuffer {
  private readonly capacity: number
  private readonly buffer: DiagnosticEntry[] = []

  constructor(capacity = DEFAULT_RING_BUFFER_CAPACITY) {
    this.capacity = Math.max(1, capacity)
  }

  record(level: DiagnosticLevel, event: string, detail?: Record<string, unknown>): DiagnosticEntry {
    const entry: DiagnosticEntry = {
      time: new Date().toISOString(),
      level,
      event,
      ...(detail !== undefined ? { detail } : {}),
    }
    if (this.buffer.length >= this.capacity) {
      this.buffer.shift()
    }
    this.buffer.push(entry)
    return entry
  }

  info(event: string, detail?: Record<string, unknown>): DiagnosticEntry {
    return this.record('info', event, detail)
  }

  warn(event: string, detail?: Record<string, unknown>): DiagnosticEntry {
    return this.record('warn', event, detail)
  }

  error(event: string, detail?: Record<string, unknown>): DiagnosticEntry {
    return this.record('error', event, detail)
  }

  snapshot(): DiagnosticEntry[] {
    return this.buffer.slice()
  }

  get size(): number {
    return this.buffer.length
  }

  clear(): void {
    this.buffer.length = 0
  }
}

export interface PluginStatusDiagnosticSummary {
  reason?: string
  error?: string
  state?: MatlabState | string
  diagnostics?: DiagnosticEntry[]
  [key: string]: unknown
}

const MAX_FLUSHED_DIAGNOSTIC_ENTRIES = 50

/**
 * Safely update/overwrite bounded diagnostic fields in `<dataDir>/plugin-status.json`
 * on unexpected daemon errors without unbounded file growth.
 */
export function flushDiagnosticsToPluginStatus(
  dataDir: string,
  summary: PluginStatusDiagnosticSummary,
): void {
  const statusFile = path.join(dataDir, 'plugin-status.json')
  const tmpFile = `${statusFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    mkdirSync(dataDir, { recursive: true })
    let existing: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(readFileSync(statusFile, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>
      }
    } catch {
      // File may not exist or may be unreadable; start from fresh object.
    }

    const boundedDiagnostics = Array.isArray(summary.diagnostics)
      ? summary.diagnostics.slice(-MAX_FLUSHED_DIAGNOSTIC_ENTRIES)
      : undefined

    const daemonDiagnostics: Record<string, unknown> = {
      updatedAt: new Date().toISOString(),
      daemonPid: process.pid,
      ...(summary.reason !== undefined ? { reason: String(summary.reason).slice(0, 256) } : {}),
      ...(summary.error !== undefined ? { error: String(summary.error).slice(0, 1024) } : {}),
      ...(summary.state !== undefined ? { state: summary.state } : {}),
      ...(boundedDiagnostics !== undefined ? { recentEvents: boundedDiagnostics } : {}),
    }

    for (const [key, value] of Object.entries(summary)) {
      if (key === 'reason' || key === 'error' || key === 'state' || key === 'diagnostics') {
        continue
      }
      daemonDiagnostics[key] = value
    }

    const updated: Record<string, unknown> = {
      ...existing,
      updatedAt: new Date().toISOString(),
      daemonDiagnostics,
    }

    writeFileSync(tmpFile, `${JSON.stringify(updated, null, 2)}\n`, 'utf8')
    renameSync(tmpFile, statusFile)
  } catch {
    try {
      unlinkSync(tmpFile)
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

export type MatlabProcessController = Pick<
  MatlabProcessManager,
  'start' | 'stop' | 'isHealthy' | 'isOwnedChildRunning'
>

export interface MatlabStateMachineOptions {
  processManager: MatlabProcessController
  tmpDir: string
  tmpMaxSizeMiB: number
  stateDir: string
  idleTimeoutMs: number
  healthCheckTtlMs?: number
  canIdleStop?: () => boolean
  onIdleStopped?: () => void | Promise<void>
  onStateChange?: (from: MatlabState, to: MatlabState, reason?: string) => void
  diagnostics?: DiagnosticRingBuffer
  now?: () => number
}

/**
 * Single-flight lifecycle state machine for the shared MATLAB process.
 *
 * Enforces strict transitions across `IDLE`, `STARTING`, `RUNNING`, and
 * `STOPPING`, tracks in-flight requests, performs quick admission health
 * checks, and reclaims MATLAB when idle.
 */
export class MatlabStateMachine {
  private readonly processManager: MatlabProcessController
  private readonly tmpDir: string
  private readonly tmpMaxSizeMiB: number
  private readonly stateDir: string
  private readonly idleTimeoutMs: number
  private readonly healthCheckTtlMs: number
  private readonly canIdleStop?: () => boolean
  private readonly onIdleStopped?: () => void | Promise<void>
  private readonly onStateChange?: (from: MatlabState, to: MatlabState, reason?: string) => void
  readonly diagnostics: DiagnosticRingBuffer
  private readonly now: () => number

  private _state: MatlabState = 'IDLE'
  private startingPromise: Promise<void> | null = null
  private stoppingPromise: Promise<void> | null = null
  private readonly inFlight = new Set<string>()
  private lastActivityMs: number
  private lastHealthCheckMs = 0
  private idleTimer: NodeJS.Timeout | null = null
  private disposed = false

  constructor(options: MatlabStateMachineOptions) {
    this.processManager = options.processManager
    this.tmpDir = options.tmpDir
    this.tmpMaxSizeMiB = options.tmpMaxSizeMiB
    this.stateDir = options.stateDir
    this.idleTimeoutMs = Math.max(0, options.idleTimeoutMs)
    this.healthCheckTtlMs = options.healthCheckTtlMs ?? DEFAULT_HEALTH_CHECK_TTL_MS
    this.canIdleStop = options.canIdleStop
    this.onIdleStopped = options.onIdleStopped
    this.onStateChange = options.onStateChange
    this.diagnostics = options.diagnostics ?? new DiagnosticRingBuffer()
    this.now = options.now ?? Date.now
    this.lastActivityMs = this.now()

    if (this.idleTimeoutMs > 0) {
      const intervalMs = Math.min(500, Math.max(50, Math.floor(this.idleTimeoutMs / 4)))
      this.idleTimer = setInterval(() => {
        this.checkIdle()
      }, intervalMs)
      this.idleTimer.unref?.()
    }
  }

  get state(): MatlabState {
    return this._state
  }

  get inFlightCount(): number {
    return this.inFlight.size
  }

  get lastActivity(): number {
    return this.lastActivityMs
  }

  touchActivity(): void {
    this.lastActivityMs = this.now()
  }

  beginRequest(reqKey: string): void {
    this.inFlight.add(reqKey)
    this.touchActivity()
  }

  endRequest(reqKey: string): void {
    this.inFlight.delete(reqKey)
    this.touchActivity()
  }

  clearInFlight(): void {
    this.inFlight.clear()
    this.touchActivity()
  }

  /**
   * Ensure MATLAB is running and healthy. Concurrent callers share a single
   * in-flight startup or wait for an in-flight stop before starting.
   */
  async ensureReady(): Promise<void> {
    while (true) {
      if (this._state === 'STOPPING' && this.stoppingPromise) {
        await this.stoppingPromise
        continue
      }

      if (this._state === 'STARTING' && this.startingPromise) {
        return await this.startingPromise
      }

      if (this._state === 'RUNNING') {
        const ownedAlive = this.processManager.isOwnedChildRunning()
        if (ownedAlive && this.now() - this.lastHealthCheckMs < this.healthCheckTtlMs) {
          this.touchActivity()
          return
        }
        const healthy = await this.processManager.isHealthy()
        if (healthy) {
          this.lastHealthCheckMs = this.now()
          this.touchActivity()
          return
        }
        // Re-check state after await in case another caller transitioned first.
        if (this._state === 'RUNNING') {
          this.diagnostics.warn('matlab.admission_health_failed')
          this.transition('IDLE', 'health-check-failed')
        }
        continue
      }

      // Transition from IDLE -> STARTING synchronously before any await.
      this.transition('STARTING', 'ensure-ready')
      const startTask = this.runStart().finally(() => {
        if (this.startingPromise === startTask) {
          this.startingPromise = null
        }
      })

      this.startingPromise = startTask
      return await startTask
    }
  }

  private async runStart(): Promise<void> {
    try {
      await cleanupTmpIfNeeded({
        tmpDir: this.tmpDir,
        maxMiB: this.tmpMaxSizeMiB,
        stateDir: this.stateDir,
        allowWhileRunning: false,
        isMatlabRunning: () => this.processManager.isHealthy(),
        nowMs: this.now,
      })
      await this.processManager.start()
      this.lastHealthCheckMs = this.now()
      this.touchActivity()
      this.transition('RUNNING', 'started')
    } catch (error) {
      this.diagnostics.error('matlab.start_failed', {
        message: error instanceof Error ? error.message : String(error),
      })
      if (this.state === 'STARTING') {
        this.transition('IDLE', 'start-failed')
      }
      throw error
    }
  }

  /**
   * Single-flight stop of MATLAB followed by safe bounded temporary cleanup.
   */
  async stop(reason: string): Promise<void> {
    if (this.currentState() === 'IDLE') {
      return
    }

    if (this.currentState() === 'STOPPING' && this.stoppingPromise) {
      return await this.stoppingPromise
    }

    if (this.currentState() === 'STARTING' && this.startingPromise) {
      try {
        await this.startingPromise
      } catch {
        // If startup failed, state is already IDLE.
      }
      if (this.currentState() === 'IDLE') {
        return
      }
      if (this.currentState() === 'STOPPING' && this.stoppingPromise) {
        return await this.stoppingPromise
      }
    }

    this.transition('STOPPING', reason)
    const stopTask = this.runStop(reason).finally(() => {
      if (this.stoppingPromise === stopTask) {
        this.stoppingPromise = null
      }
    })

    this.stoppingPromise = stopTask
    return await stopTask
  }

  private currentState(): MatlabState {
    return this._state
  }

  private async runStop(reason: string): Promise<void> {
    try {
      const matlabExited = await this.processManager.stop()
      await cleanupTmpIfNeeded({
        tmpDir: this.tmpDir,
        maxMiB: this.tmpMaxSizeMiB,
        stateDir: this.stateDir,
        allowWhileRunning: matlabExited,
        isMatlabRunning: () => this.processManager.isHealthy(),
        nowMs: this.now,
      })
    } finally {
      this.lastHealthCheckMs = 0
      if (this.state === 'STOPPING') {
        this.transition('IDLE', reason)
      }
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.idleTimer !== null) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
  }

  private checkIdle(): void {
    if (this.disposed || this.idleTimeoutMs <= 0) return
    if (this._state !== 'RUNNING') return
    if (this.inFlight.size > 0) return
    if (this.now() - this.lastActivityMs < this.idleTimeoutMs) return
    if (this.canIdleStop && !this.canIdleStop()) return

    this.diagnostics.info('matlab.idle_reclaim_triggered', {
      idleMs: this.now() - this.lastActivityMs,
    })

    void this.stop('idle-timeout')
      .then(async () => {
        if (!this.disposed && this._state === 'IDLE' && this.inFlight.size === 0) {
          await this.onIdleStopped?.()
        }
      })
      .catch(error => {
        this.diagnostics.error('matlab.idle_reclaim_failed', {
          message: error instanceof Error ? error.message : String(error),
        })
      })
  }

  private transition(next: MatlabState, reason?: string): void {
    const prev = this._state
    if (prev === next) return
    this._state = next
    this.diagnostics.info('matlab.state_transition', { from: prev, to: next, reason })
    this.onStateChange?.(prev, next, reason)
  }
}
