import { spawn } from 'node:child_process'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computePipeName } from '../config/runtime.js'

const CONNECT_TOTAL_TIMEOUT_MS = 5_000
const INITIAL_BACKOFF_MS = 50
const MAX_BACKOFF_MS = 500
const RESPAWN_AFTER_MS = 1_000

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function resolvePipeName(): string {
  const configured = process.env.MATLAB_LAZY_PIPE_NAME?.trim()
  if (configured) return configured
  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  const dataDir = process.env.MATLAB_LAZY_DATA_DIR?.trim() || path.join(dshHome, 'matlab-lazy-mcp')
  return computePipeName(dataDir)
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
      if (!retriable || elapsed >= CONNECT_TOTAL_TIMEOUT_MS) {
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

      const remaining = CONNECT_TOTAL_TIMEOUT_MS - (Date.now() - startedAt)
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

function exitAfterStdoutFlush(code: number): void {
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

function main(): void {
  const pipeName = resolvePipeName()
  const daemonScript = resolveDaemonScript()
  const serverArgs = process.argv.slice(2)

  // Buffer incoming stdin chunks immediately before the pipe connects so
  // early MCP requests (such as `initialize`) are never dropped.
  const bufferedChunks: Buffer[] = []
  let stdinEnded = false
  let activeSocket: net.Socket | null = null

  const onStdinData = (chunk: Buffer | string): void => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (activeSocket) {
      if (!activeSocket.destroyed && activeSocket.writable) {
        try {
          activeSocket.write(buf)
        } catch (err) {
          if (!isIgnorableStreamError(err)) {
            process.exit(1)
          }
        }
      }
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
      process.exit(0)
    }
    process.exit(1)
  })

  void connectOrSpawnDaemon(pipeName, daemonScript, serverArgs)
    .then(socket => {
      activeSocket = socket

      socket.on('error', err => {
        if (!isIgnorableStreamError(err)) {
          process.exit(stdinEnded ? 0 : 1)
        }
      })

      socket.on('data', (chunk: Buffer) => {
        if (!process.stdout.destroyed && process.stdout.writable) {
          try {
            process.stdout.write(chunk)
          } catch (err) {
            if (isIgnorableStreamError(err)) {
              socket.destroy()
              process.exit(0)
            }
          }
        }
      })

      socket.on('close', () => {
        exitAfterStdoutFlush(stdinEnded ? 0 : 1)
      })

      // Flush buffered stdin chunks in order.
      for (const chunk of bufferedChunks) {
        if (!socket.destroyed && socket.writable) {
          try {
            socket.write(chunk)
          } catch {
            break
          }
        }
      }
      bufferedChunks.length = 0

      if (stdinEnded && !socket.destroyed) {
        try {
          socket.end()
        } catch {
          // Ignore.
        }
      }
    })
    .catch(() => {
      process.exit(1)
    })
}

main()
