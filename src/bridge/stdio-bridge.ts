import { spawn } from 'node:child_process'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computePipeName } from '../config/runtime.js'
import { sleep } from '../utils/atomic-fs.js'
import { buildBridgeConnectFailureMessage } from '../utils/diagnostics.js'

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const MIN_CONNECT_TIMEOUT_MS = 500
const MAX_CONNECT_TIMEOUT_MS = 120_000
const INITIAL_BACKOFF_MS = 50
const MAX_BACKOFF_MS = 500
const RESPAWN_AFTER_MS = 1_500
const MAX_REPLAY_BYTES = 1024 * 1024
const MAX_HANDOFF_RETRIES = 3

function resolveConnectTimeoutMs(): number {
  const raw = process.env.MATLAB_LAZY_CONNECT_TIMEOUT_MS?.trim()
  if (!raw) return DEFAULT_CONNECT_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CONNECT_TIMEOUT_MS
  return Math.min(MAX_CONNECT_TIMEOUT_MS, Math.max(MIN_CONNECT_TIMEOUT_MS, Math.floor(parsed)))
}

function resolveDataDir(): string {
  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return process.env.MATLAB_LAZY_DATA_DIR?.trim() || path.join(dshHome, 'matlab-lazy-mcp')
}

function resolvePipeName(): string {
  const configured = process.env.MATLAB_LAZY_PIPE_NAME?.trim()
  if (configured) return configured
  return computePipeName(resolveDataDir())
}

function resolveDaemonScript(): string {
  const configured = process.env.MATLAB_LAZY_DAEMON_SCRIPT?.trim()
  if (configured) return path.resolve(configured)
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(currentDir, '..', 'daemon', 'main.js')
}

function spawnDetachedDaemon(daemonScript: string, serverArgs: string[]): void {
  const child = spawn(process.execPath, [daemonScript, ...serverArgs], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
    cwd: process.cwd(),
  })
  child.on('error', () => {
    // Connection retry loop will surface failure if the daemon cannot start.
  })
  child.unref()
}

function tryConnectOnce(pipeName: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipeName)
    const onError = (err: Error): void => {
      socket.off('connect', onConnect)
      socket.destroy()
      reject(err)
    }
    const onConnect = (): void => {
      socket.off('error', onError)
      resolve(socket)
    }
    socket.once('error', onError)
    socket.once('connect', onConnect)
  })
}

async function connectOrSpawnDaemon(
  pipeName: string,
  daemonScript: string,
  serverArgs: string[],
  connectTimeoutMs: number,
): Promise<net.Socket> {
  const startedAt = Date.now()
  let backoffMs = INITIAL_BACKOFF_MS
  let spawnCount = 0
  let firstSpawnAt = 0

  while (true) {
    try {
      return await tryConnectOnce(pipeName)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      const retriable = code === 'ENOENT' || code === 'ECONNREFUSED'
      const elapsed = Date.now() - startedAt
      if (!retriable || elapsed >= connectTimeoutMs) {
        throw error
      }

      if (spawnCount === 0) {
        spawnDetachedDaemon(daemonScript, serverArgs)
        spawnCount = 1
        firstSpawnAt = Date.now()
      } else if (
        spawnCount === 1
        && code === 'ENOENT'
        && Date.now() - firstSpawnAt >= RESPAWN_AFTER_MS
      ) {
        spawnDetachedDaemon(daemonScript, serverArgs)
        spawnCount = 2
      }

      const remaining = connectTimeoutMs - (Date.now() - startedAt)
      if (remaining <= 0) {
        throw error
      }
      await sleep(Math.min(backoffMs, remaining))
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2)
    }
  }
}

function isIgnorableStreamError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'EPIPE' || code === 'ECONNRESET' || code === 'ERR_STREAM_DESTROYED'
}

function writeStderrFatal(
  pipeName: string,
  daemonScript: string,
  error: unknown,
): void {
  const message = buildBridgeConnectFailureMessage({
    pipeName,
    daemonScript,
    dataDir: resolveDataDir(),
    nodePath: process.execPath,
    error,
  })
  try {
    process.stderr.write(`${message}\n`)
  } catch {
    // Ignore stderr errors.
  }
}

function main(): void {
  const pipeName = resolvePipeName()
  const daemonScript = resolveDaemonScript()
  const serverArgs = process.argv.slice(2)
  const connectTimeoutMs = resolveConnectTimeoutMs()
  const connectStartedAt = Date.now()

  // Buffer incoming stdin chunks immediately before the pipe connects so
  // early MCP requests (such as `initialize`) are never dropped.
  const bufferedChunks: Buffer[] = []
  // Keep a bounded copy of initial client bytes until the first response byte
  // arrives from the daemon, enabling transparent retry if we hit a daemon
  // that was mid-shutdown during connection handoff.
  const replayChunks: Buffer[] = []
  let replayBytes = 0
  let replayValid = true
  let receivedAnyByte = false
  let handoffRetries = 0

  let stdinEnded = false
  let activeSocket: net.Socket | null = null
  let exiting = false
  let connecting = false

  const exitAfterStdoutFlush = (code: number): void => {
    if (exiting) return
    exiting = true
    if (process.stdout.destroyed || !process.stdout.writableNeedDrain) {
      process.exit(code)
    }
    const timer = setTimeout(() => process.exit(code), 1_000)
    timer.unref?.()
    process.stdout.once('drain', () => {
      clearTimeout(timer)
      process.exit(code)
    })
  }

  const recordReplayChunk = (buf: Buffer): void => {
    if (receivedAnyByte || !replayValid) return
    if (replayBytes + buf.length > MAX_REPLAY_BYTES) {
      replayValid = false
      replayChunks.length = 0
      replayBytes = 0
      return
    }
    replayChunks.push(buf)
    replayBytes += buf.length
  }

  const clearReplayBuffer = (): void => {
    replayChunks.length = 0
    replayBytes = 0
  }

  const writeToSocketWithBackpressure = (socket: net.Socket, buf: Buffer): boolean => {
    if (socket.destroyed || !socket.writable) return false
    try {
      const ok = socket.write(buf)
      if (!ok && !stdinEnded) {
        process.stdin.pause()
        socket.once('drain', () => {
          if (!stdinEnded && activeSocket === socket && !socket.destroyed) {
            process.stdin.resume()
          }
        })
      }
      return true
    } catch (err) {
      if (!isIgnorableStreamError(err)) {
        exitAfterStdoutFlush(1)
      }
      return false
    }
  }

  const onStdinData = (chunk: Buffer | string): void => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    recordReplayChunk(buf)
    if (activeSocket) {
      writeToSocketWithBackpressure(activeSocket, buf)
    } else {
      bufferedChunks.push(buf)
    }
  }

  const onStdinEnd = (): void => {
    if (stdinEnded) return
    stdinEnded = true
    if (activeSocket && !activeSocket.destroyed) {
      try {
        activeSocket.end()
      } catch {
        // Ignore broken pipe.
      }
    }
  }

  process.stdin.on('data', onStdinData)
  process.stdin.on('end', onStdinEnd)
  process.stdin.on('close', onStdinEnd)
  process.stdin.on('error', err => {
    if (!isIgnorableStreamError(err)) {
      onStdinEnd()
    }
  })

  process.stdout.on('error', err => {
    if (isIgnorableStreamError(err)) {
      exitAfterStdoutFlush(0)
      return
    }
    exitAfterStdoutFlush(1)
  })

  const attachSocket = (socket: net.Socket, isRetry: boolean): void => {
    activeSocket = socket
    let socketHadError = false

    socket.on('error', err => {
      if (!isIgnorableStreamError(err)) {
        socketHadError = true
      }
    })

    socket.on('data', (chunk: Buffer) => {
      if (!receivedAnyByte) {
        receivedAnyByte = true
        clearReplayBuffer()
      }
      if (!process.stdout.destroyed && process.stdout.writable) {
        try {
          const ok = process.stdout.write(chunk)
          if (!ok && !socket.destroyed) {
            socket.pause()
            process.stdout.once('drain', () => {
              if (!socket.destroyed) {
                socket.resume()
              }
            })
          }
        } catch (err) {
          if (isIgnorableStreamError(err)) {
            socket.destroy()
            exitAfterStdoutFlush(0)
          }
        }
      }
    })

    socket.on('close', () => {
      if (activeSocket === socket) {
        activeSocket = null
      }
      if (exiting) return

      const canRetryHandoff =
        !receivedAnyByte
        && !stdinEnded
        && replayValid
        && handoffRetries < MAX_HANDOFF_RETRIES
        && Date.now() - connectStartedAt < connectTimeoutMs

      if (canRetryHandoff) {
        handoffRetries += 1
        void sleep(INITIAL_BACKOFF_MS).then(() => {
          if (!exiting && !stdinEnded) {
            startConnect(true)
          }
        })
        return
      }

      if (socketHadError) {
        exitAfterStdoutFlush(stdinEnded ? 0 : 1)
        return
      }
      exitAfterStdoutFlush(stdinEnded ? 0 : 1)
    })

    const initialPayloads = isRetry
      ? [...replayChunks, ...bufferedChunks]
      : [...bufferedChunks]
    bufferedChunks.length = 0

    for (const chunk of initialPayloads) {
      if (!writeToSocketWithBackpressure(socket, chunk)) {
        break
      }
    }

    if (stdinEnded && !socket.destroyed) {
      try {
        socket.end()
      } catch {
        // Ignore.
      }
    }
  }

  const startConnect = (isRetry: boolean): void => {
    if (connecting || exiting) return
    connecting = true
    const remainingMs = Math.max(
      MIN_CONNECT_TIMEOUT_MS,
      connectTimeoutMs - (Date.now() - connectStartedAt),
    )
    void connectOrSpawnDaemon(pipeName, daemonScript, serverArgs, remainingMs)
      .then(socket => {
        connecting = false
        attachSocket(socket, isRetry)
      })
      .catch(error => {
        connecting = false
        writeStderrFatal(pipeName, daemonScript, error)
        exitAfterStdoutFlush(1)
      })
  }

  startConnect(false)
}

main()
