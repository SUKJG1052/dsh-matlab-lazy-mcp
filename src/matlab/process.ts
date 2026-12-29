import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { atomicWriteFileSync, readJsonObjectSafe, sleep } from '../utils/atomic-fs.js'
import {
  classifyMatlabFailure,
  formatAgentDiagnosticMessage,
  type AgentDiagnosticReport,
} from '../utils/diagnostics.js'
import { stageBootScript } from './boot-script.js'
import { removeEntry } from './cleanup.js'

export const DEFAULT_SESSION_WAIT_MS = 120_000
export const MATLAB_GRACEFUL_STOP_TIMEOUT_MS = 12_000

export interface SessionDetails {
  pid: number
  port: number
}

export class MatlabStartupError extends Error {
  readonly reason: 'matlab-missing' | 'session-start-failed'
  readonly diagnostic?: AgentDiagnosticReport

  constructor(
    reason: 'matlab-missing' | 'session-start-failed',
    message: string,
    diagnostic?: AgentDiagnosticReport,
  ) {
    super(message)
    this.name = 'MatlabStartupError'
    this.reason = reason
    this.diagnostic = diagnostic
  }
}

/**
 * Zero-subprocess process liveness check using Node.js native `process.kill(pid, 0)`.
 *
 * Returns `true` when the signal check succeeds or fails with `EPERM`
 * (process exists, owned by another user/elevation); returns `false` on `ESRCH`.
 */
export function isProcessAlive(pid: number | undefined | null): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    return code === 'EPERM'
  }
}

/**
 * Probe whether a local TCP port is actively accepting connections.
 */
export function isTcpListening(port: number, timeoutMs = 1000): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve(false)
  }
  return new Promise(resolve => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export function defaultSessionFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MATLAB_LAZY_SESSION_FILE?.trim()
  if (override) return path.resolve(override)
  const appData = env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'MathWorks', 'MATLAB MCP Server', 'v1', 'sessionDetails.json')
}

export function readSessionDetails(sessionFile: string): SessionDetails | null {
  try {
    const raw = JSON.parse(readFileSync(sessionFile, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    const pid = Number(record.pid)
    const port = Number(record.port)
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0) {
      return null
    }
    return { pid, port }
  } catch {
    return null
  }
}

export async function isSessionHealthy(sessionFile: string): Promise<boolean> {
  const details = readSessionDetails(sessionFile)
  if (!details) return false
  if (!isProcessAlive(details.pid)) return false
  return isTcpListening(details.port)
}

export function killProcessTree(pid: number, timeoutMs = 15_000): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: timeoutMs,
    })
    return result.status === 0 || !isProcessAlive(pid)
  } catch {
    return !isProcessAlive(pid)
  }
}

/**
 * Non-blocking `taskkill /PID <pid> /T /F` so stopping a stuck child process
 * never freezes the daemon's Named Pipe event loop.
 */
export function killProcessTreeAsync(pid: number, timeoutMs = 15_000): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(false)
  return new Promise(resolve => {
    let settled = false
    const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {
        // Ignore.
      }
      resolve(!isProcessAlive(pid))
    }, timeoutMs)
    timer.unref?.()

    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code === 0 || !isProcessAlive(pid))
    }

    child.once('error', () => finish(null))
    child.once('exit', code => finish(code))
  })
}

function getProcessImageName(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    const result = spawnSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 3_000 },
    )
    const stdout = result.stdout ?? ''
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line.startsWith('"')) continue
      const match = /^"([^"]+)"/.exec(line)
      if (match?.[1]) {
        return match[1]
      }
    }
    return null
  } catch {
    return null
  }
}

export interface ParsedReadyLine {
  status: 'READY' | 'ERROR'
  pid: number | null
  gen: number | null
  raw: string
}

export function parseReadyLine(readyText: string): ParsedReadyLine | null {
  const trimmed = readyText.trim()
  if (!trimmed) return null
  const status: 'READY' | 'ERROR' | null = trimmed.startsWith('READY')
    ? 'READY'
    : trimmed.startsWith('ERROR')
      ? 'ERROR'
      : null
  if (!status) return null
  let pid: number | null = null
  let gen: number | null = null
  for (const token of trimmed.split(/\s+/)) {
    if (token.startsWith('pid=')) {
      const value = Number(token.slice(4))
      if (Number.isInteger(value) && value > 0) pid = value
    } else if (token.startsWith('gen=')) {
      const value = Number(token.slice(4))
      if (Number.isInteger(value) && value >= 0) gen = value
    }
  }
  return { status, pid, gen, raw: trimmed }
}

function isFile(candidate: string | undefined): candidate is string {
  if (!candidate) return false
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

function readTextSafe(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function readBootStatusTail(file: string, maxChars = 512): string | null {
  const content = readTextSafe(file)
  if (!content) return null
  const lines = content
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return null
  const joined = lines.slice(-6).join(' | ')
  return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined
}

export interface MatlabProcessManagerOptions {
  matlabExe?: string
  bootScript: string
  bootDir: string
  stateDir: string
  tmpDir: string
  workspace: string
  sessionFile?: string
  sessionWaitMs?: number
  env?: NodeJS.ProcessEnv
  onDiagnostic?: (event: string, detail?: Record<string, unknown>) => void
}

/**
 * Owns the shared MATLAB child process directly inside the singleton Daemon
 * (no separate detached Holder process). Keeps MATLAB's stdin pipe open so the
 * interactive `-nodesktop` session remains at its idle command prompt ready for
 * connector eval requests.
 */
export class MatlabProcessManager {
  private readonly matlabExe: string | undefined
  private readonly bootScript: string
  private readonly bootDir: string
  private readonly stateDir: string
  private readonly tmpDir: string
  private readonly workspace: string
  private readonly sessionFile: string
  private readonly sessionWaitMs: number
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly onDiagnostic?: (event: string, detail?: Record<string, unknown>) => void

  private child: ChildProcess | null = null
  private ownedMatlabPid: number | null = null
  private generation = 0

  constructor(options: MatlabProcessManagerOptions) {
    this.matlabExe = options.matlabExe
    this.bootScript = options.bootScript
    this.bootDir = options.bootDir
    this.stateDir = options.stateDir
    this.tmpDir = options.tmpDir
    this.workspace = options.workspace
    this.sessionFile = options.sessionFile ?? defaultSessionFilePath(options.env)
    this.sessionWaitMs = options.sessionWaitMs ?? DEFAULT_SESSION_WAIT_MS
    this.baseEnv = options.env ?? process.env
    this.onDiagnostic = options.onDiagnostic
  }

  get readyFile(): string {
    return path.join(this.stateDir, 'shared_matlab.ready')
  }

  get bootStatusFile(): string {
    return path.join(this.stateDir, 'shared_matlab.boot_status.txt')
  }

  get pidFile(): string {
    return path.join(this.stateDir, 'shared_matlab.pid.json')
  }

  hasMatlabExecutable(): boolean {
    return isFile(this.matlabExe)
  }

  isOwnedChildRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed
  }

  async isHealthy(): Promise<boolean> {
    return isSessionHealthy(this.sessionFile)
  }

  /**
   * Ensure a healthy shared MATLAB session is running.
   * Reuses an existing healthy session if available; otherwise spawns MATLAB
   * directly with `windowsHide: true` and keeps stdin open.
   */
  async start(): Promise<void> {
    if (await this.isHealthy()) {
      this.onDiagnostic?.('matlab.reused', { sessionFile: this.sessionFile })
      return
    }

    if (!isFile(this.matlabExe)) {
      throw this.createStartupError(
        'matlab-missing',
        'matlab-mcp daemon: matlab.exe was not found.',
      )
    }

    if (!isFile(this.bootScript)) {
      throw this.createStartupError(
        'session-start-failed',
        `matlab-mcp daemon: boot script is missing: ${this.bootScript}`,
      )
    }

    mkdirSync(this.stateDir, { recursive: true })
    mkdirSync(this.tmpDir, { recursive: true })
    mkdirSync(this.workspace, { recursive: true })

    // Reclaim any orphan MATLAB recorded from a previous crashed daemon.
    await this.reclaimPreviousPidFile()
    this.clearStateFiles()

    let stagedBoot: string
    try {
      stagedBoot = stageBootScript(this.bootScript, this.bootDir)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw this.createStartupError(
        'session-start-failed',
        `matlab-mcp daemon: could not stage MATLAB boot script: ${message}`,
      )
    }

    this.generation += 1
    const bootRef = stagedBoot.replace(/\\/g, '/')
    const bootLiteral = bootRef.replace(/'/g, "''")
    const matlabArgs = [
      '-nodesktop',
      '-noDisplayDesktop',
      '-wait',
      '-r',
      `run('${bootLiteral}')`,
    ]

    const childEnv: NodeJS.ProcessEnv = {
      ...this.baseEnv,
      TEMP: this.tmpDir,
      TMP: this.tmpDir,
      WINDIR: this.baseEnv.WINDIR ?? this.baseEnv.SystemRoot ?? 'C:\\Windows',
      MATLAB_MCP_LAUNCHER_STATE: this.stateDir,
      MATLAB_MCP_LAUNCHER_GEN: String(this.generation),
    }

    const child = spawnExecutable(this.matlabExe, matlabArgs, {
      cwd: this.workspace,
      env: childEnv,
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    })

    this.child = child
    this.ownedMatlabPid = child.pid ?? null
    this.onDiagnostic?.('matlab.spawned', { pid: child.pid, gen: this.generation })

    // Guard against unhandled EPIPE if MATLAB closes stdin during exit/crash.
    child.stdin?.on('error', () => {
      // Ignored; exit handler performs lifecycle cleanup.
    })

    const childExit: { info: { code: number | null; signal: NodeJS.Signals | null } | null } = {
      info: null,
    }
    child.once('exit', (code, signal) => {
      childExit.info = { code, signal }
      if (this.child === child) {
        this.child = null
      }
      this.onDiagnostic?.('matlab.exited', { pid: child.pid, code, signal })
    })
    child.once('error', error => {
      childExit.info = { code: -1, signal: null }
      this.onDiagnostic?.('matlab.spawn_error', { message: error.message })
    })

    const deadline = Date.now() + this.sessionWaitMs
    while (Date.now() < deadline) {
      const readyText = readTextSafe(this.readyFile)
      if (readyText !== null) {
        const parsed = parseReadyLine(readyText)
        if (parsed?.status === 'ERROR') {
          const bootStatus = readBootStatusTail(this.bootStatusFile)
          await this.stop()
          throw this.createStartupError(
            'session-start-failed',
            `matlab-mcp daemon: MATLAB boot failed: ${parsed.raw}`,
            bootStatus,
          )
        }
        if (parsed?.status === 'READY') {
          // Ignore stale READY lines written by a prior generation.
          if (parsed.gen !== null && parsed.gen !== this.generation) {
            await sleep(150)
            continue
          }
          if (parsed.pid !== null) {
            const details = readSessionDetails(this.sessionFile)
            if (details && details.pid === parsed.pid && (await isTcpListening(details.port))) {
              this.ownedMatlabPid = parsed.pid
              this.writePidFile(parsed.pid, details.port, [this.matlabExe, ...matlabArgs])
              this.onDiagnostic?.('matlab.ready', {
                pid: parsed.pid,
                port: details.port,
                gen: this.generation,
              })
              return
            }
          }
        }
      }
      if (childExit.info !== null) {
        const bootStatus = readBootStatusTail(this.bootStatusFile)
        await this.stop()
        throw this.createStartupError(
          'session-start-failed',
          `matlab-mcp daemon: MATLAB exited before becoming ready (code=${childExit.info.code})`,
          bootStatus,
        )
      }
      await sleep(150)
    }

    const bootStatus = readBootStatusTail(this.bootStatusFile)
    await this.stop()
    throw this.createStartupError(
      'session-start-failed',
      `matlab-mcp daemon: timed out waiting for shared MATLAB session after ${this.sessionWaitMs}ms`,
      bootStatus,
    )
  }

  /**
   * Stop MATLAB cleanly via stdin `exit\n`, falling back to `taskkill /T /F`
   * if it does not exit within the graceful budget.
   */
  async stop(): Promise<boolean> {
    const child = this.child
    const trackedPid = this.ownedMatlabPid

    if (child && child.exitCode === null) {
      const exited = new Promise<void>(resolve => {
        child.once('exit', () => resolve())
      })
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write('exit\n')
          child.stdin.end()
        }
      } catch {
        // Ignore broken pipe.
      }
      const graceful = await Promise.race([
        exited.then(() => true),
        sleep(MATLAB_GRACEFUL_STOP_TIMEOUT_MS).then(() => false),
      ])
      if (!graceful && child.pid) {
        await killProcessTreeAsync(child.pid)
        await Promise.race([exited, sleep(3000)])
      }
    }

    // MATLAB wrapper `matlab.exe` can launch child `MATLAB.exe` with a different PID.
    if (trackedPid && isProcessAlive(trackedPid)) {
      await killProcessTreeAsync(trackedPid)
      const deadline = Date.now() + 3000
      while (Date.now() < deadline && isProcessAlive(trackedPid)) {
        await sleep(100)
      }
    }

    this.child = null
    this.ownedMatlabPid = null
    this.clearStateFiles()
    return !(trackedPid && isProcessAlive(trackedPid))
  }

  /**
   * Synchronously force-kill owned MATLAB processes during fatal daemon crashes.
   */
  forceKillOwnedSync(): void {
    const childPid = this.child?.pid
    const trackedPid = this.ownedMatlabPid
    if (childPid && isProcessAlive(childPid)) {
      killProcessTree(childPid, 5_000)
    }
    if (trackedPid && trackedPid !== childPid && isProcessAlive(trackedPid)) {
      killProcessTree(trackedPid, 5_000)
    }
    this.child = null
    this.ownedMatlabPid = null
    this.clearStateFiles()
  }

  private writePidFile(matlabPid: number, port: number, command: string[]): void {
    try {
      const imageName = this.matlabExe ? path.basename(this.matlabExe) : 'matlab.exe'
      atomicWriteFileSync(
        this.pidFile,
        JSON.stringify(
          {
            matlab_pid: matlabPid,
            daemon_pid: process.pid,
            gen: this.generation,
            started_at: new Date().toISOString(),
            mode: 'nodesktop-interactive',
            image_name: imageName,
            command,
            cwd: this.workspace,
            session_port: port,
          },
          null,
          2,
        ),
      )
    } catch {
      // Best-effort diagnostics.
    }
  }

  private async reclaimPreviousPidFile(): Promise<void> {
    if (!existsSync(this.pidFile)) return
    const data = readJsonObjectSafe(this.pidFile)
    if (!data) return
    const oldMatlabPid = Number(data.matlab_pid)
    const oldDaemonPid = Number(data.daemon_pid)
    const oldSessionPort = Number(data.session_port)
    const recordedImage = typeof data.image_name === 'string' && data.image_name.trim() !== ''
      ? data.image_name.trim().toLowerCase()
      : null

    if (
      Number.isInteger(oldDaemonPid)
      && oldDaemonPid > 0
      && oldDaemonPid !== process.pid
      && isProcessAlive(oldDaemonPid)
    ) {
      return
    }
    if (!Number.isInteger(oldMatlabPid) || oldMatlabPid <= 0 || !isProcessAlive(oldMatlabPid)) {
      return
    }
    if (oldMatlabPid === process.pid || oldMatlabPid === process.ppid) {
      this.onDiagnostic?.('matlab.orphan_pid_skipped', {
        pid: oldMatlabPid,
        reason: 'self-or-parent-pid',
      })
      return
    }

    const sessionDetails = readSessionDetails(this.sessionFile)
    let confirmed = sessionDetails !== null && sessionDetails.pid === oldMatlabPid
    if (!confirmed && Number.isInteger(oldSessionPort) && oldSessionPort > 0 && oldSessionPort <= 65535) {
      confirmed = await isTcpListening(oldSessionPort, 500)
    }
    if (!confirmed) {
      const imageName = getProcessImageName(oldMatlabPid)?.toLowerCase() ?? null
      if (imageName && (imageName === 'matlab.exe' || (recordedImage !== null && imageName === recordedImage))) {
        confirmed = true
      }
    }

    if (!confirmed) {
      this.onDiagnostic?.('matlab.orphan_pid_skipped', {
        pid: oldMatlabPid,
        reason: 'pid-reuse-guard',
      })
      return
    }

    this.onDiagnostic?.('matlab.orphan_reclaimed', { pid: oldMatlabPid })
    await killProcessTreeAsync(oldMatlabPid)
  }

  private createStartupError(
    baseReason: 'matlab-missing' | 'session-start-failed',
    rawMessage: string,
    bootStatus?: string | null,
  ): MatlabStartupError {
    const diagnostic = classifyMatlabFailure({
      baseReason,
      rawMessage,
      bootStatus,
      matlabExe: this.matlabExe,
      bootScript: this.bootScript,
      workspace: this.workspace,
      dataDir: path.dirname(this.stateDir),
      sessionFile: this.sessionFile,
      sessionWaitMs: this.sessionWaitMs,
    })
    return new MatlabStartupError(
      baseReason,
      formatAgentDiagnosticMessage(diagnostic),
      diagnostic,
    )
  }

  private clearStateFiles(): void {
    for (const file of [this.readyFile, this.bootStatusFile, this.pidFile]) {
      try {
        if (existsSync(file)) unlinkSync(file)
      } catch {
        removeEntry(file)
      }
    }
  }
}

/**
 * Spawn an executable cleanly on Windows with `windowsHide: true`.
 * `.cmd`/`.bat` wrappers (used in offline tests) are invoked via `cmd.exe /d /c`;
 * real `.exe` binaries are spawned directly without a shell.
 */
export function spawnExecutable(
  executable: string,
  args: string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    stdio: ['pipe', 'pipe' | 'ignore', 'ignore' | 'pipe']
    windowsHide: boolean
  },
): ChildProcess {
  if (/\.(cmd|bat)$/i.test(executable)) {
    const comspec = options.env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe'
    return spawn(comspec, ['/d', '/c', executable, ...args], options)
  }
  return spawn(executable, args, options)
}
