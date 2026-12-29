import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computePipeName } from '../config/runtime.js'
import { DaemonServer, DEFAULT_SHUTDOWN_GRACE_MS } from './server.js'
import { DiagnosticRingBuffer, flushDiagnosticsToPluginStatus } from './state-machine.js'

function envString(name: string): string | undefined {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function envNumber(name: string, fallback: number): number {
  const raw = envString(name)
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

function envOptionalInt(name: string): number | undefined {
  const raw = envString(name)
  if (raw === undefined) return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined
}

function extractLogFolderArg(serverArgs: string[]): string | undefined {
  for (let i = 0; i < serverArgs.length; i += 1) {
    const arg = serverArgs[i]!
    if (arg.startsWith('--log-folder=')) {
      const value = arg.slice('--log-folder='.length).trim()
      if (value) return path.resolve(value)
    } else if (arg === '--log-folder' && i + 1 < serverArgs.length) {
      const value = serverArgs[i + 1]!.trim()
      if (value) return path.resolve(value)
    }
  }
  return undefined
}

async function main(): Promise<void> {
  const dshHome = envString('DSH_HOME') ?? path.join(os.homedir(), '.dsh')
  const dataDir = path.resolve(
    envString('MATLAB_LAZY_DATA_DIR') ?? path.join(dshHome, 'matlab-lazy-mcp'),
  )
  const pipeName = envString('MATLAB_LAZY_PIPE_NAME') ?? computePipeName(dataDir)
  const serverExe = envString('MATLAB_LAZY_SERVER_EXE')
  const workspace = path.resolve(envString('MATLAB_LAZY_WORKSPACE') ?? process.cwd())
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const bootScript = path.resolve(
    envString('MATLAB_LAZY_BOOT_SCRIPT')
      ?? path.join(packageRoot, 'launcher', 'matlab_mcp_shared_boot.m'),
  )
  const matlabExe = envString('MATLAB_MCP_MATLAB_EXE') ?? envString('MATLAB_LAZY_MATLAB_EXE')
  const idleTimeoutSeconds = envNumber('MATLAB_MCP_IDLE_TIMEOUT_SECONDS', 120)
  const tmpMaxSizeMiB = envNumber('MATLAB_LAZY_TMP_MAX_MIB', 128)
  const sessionFile = envString('MATLAB_LAZY_SESSION_FILE')
  const shutdownGraceMs = envOptionalInt('MATLAB_LAZY_SHUTDOWN_GRACE_MS') ?? DEFAULT_SHUTDOWN_GRACE_MS
  const initialClientTimeoutMs = envOptionalInt('MATLAB_LAZY_INITIAL_CLIENT_TIMEOUT_MS')
  const sessionWaitMs = envOptionalInt('MATLAB_LAZY_SESSION_WAIT_MS')
  const serverArgs = process.argv.slice(2)
  const mcpLogsDir = extractLogFolderArg(serverArgs) ?? path.join(dataDir, 'mcp-error-logs')

  const diagnostics = new DiagnosticRingBuffer()
  let activeDaemon: DaemonServer | null = null

  function reportFatal(reason: string, error: unknown, state?: string): never {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    diagnostics.error(reason, { message })
    try {
      activeDaemon?.forceCleanupSync()
    } catch {
      // Best-effort cleanup before exiting.
    }
    flushDiagnosticsToPluginStatus(dataDir, {
      reason,
      error: message,
      state,
      diagnostics: diagnostics.snapshot(),
    })
    process.exit(1)
  }

  if (!serverExe) {
    return reportFatal('daemon.missing_config', new Error('MATLAB_LAZY_SERVER_EXE is required'))
  }

  const daemon = new DaemonServer({
    pipeName,
    dataDir,
    mcpLogsDir,
    serverExe: path.resolve(serverExe),
    serverArgs,
    workspace,
    bootScript,
    matlabExe: matlabExe ? path.resolve(matlabExe) : undefined,
    idleTimeoutSeconds,
    tmpMaxSizeMiB,
    sessionFile,
    sessionWaitMs,
    shutdownGraceMs,
    initialClientTimeoutMs,
    diagnostics,
  })
  activeDaemon = daemon

  process.on('uncaughtException', error => {
    reportFatal('daemon.uncaught_exception', error, daemon.matlabState)
  })

  process.on('unhandledRejection', reason => {
    reportFatal('daemon.unhandled_rejection', reason, daemon.matlabState)
  })

  let signalHandled = false
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (signalHandled) return
    signalHandled = true
    void daemon.shutdown(`signal:${signal}`).finally(() => {
      process.exit(0)
    })
  }

  process.on('SIGINT', () => handleSignal('SIGINT'))
  process.on('SIGTERM', () => handleSignal('SIGTERM'))
  process.on('SIGBREAK', () => handleSignal('SIGBREAK'))

  try {
    await daemon.start()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EADDRINUSE') {
      // Another daemon instance won the startup race on this Named Pipe.
      process.exit(0)
    }
    reportFatal('daemon.start_failed', error, daemon.matlabState)
  }

  await daemon.closed
  process.exit(0)
}

void main()
