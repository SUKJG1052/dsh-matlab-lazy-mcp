import { randomBytes } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_BACKOFF_MS = [5, 15, 35, 75]
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
  } catch {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      // Fallback busy wait when Atomics.wait is unavailable.
    }
  }
}

export interface AtomicWriteOptions {
  maxRenameRetries?: number
}

/**
 * Atomically write a file by staging into a unique sibling `.tmp` file and
 * renaming over the target. Retries transient Windows antivirus/indexer
 * `EPERM`/`EACCES`/`EBUSY` rename locks and always cleans up the temp file on failure.
 */
export function atomicWriteFileSync(
  targetPath: string,
  data: string | Buffer,
  options: AtomicWriteOptions = {},
): void {
  const maxRetries = Math.max(1, options.maxRenameRetries ?? 4)
  const dir = path.dirname(targetPath)
  const tmpFile = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    mkdirSync(dir, { recursive: true })
    if (typeof data === 'string') {
      writeFileSync(tmpFile, data, 'utf8')
    } else {
      writeFileSync(tmpFile, data)
    }

    let lastError: unknown
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      try {
        renameSync(tmpFile, targetPath)
        return
      } catch (error) {
        lastError = error
        const code = (error as NodeJS.ErrnoException)?.code
        if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt + 1 >= maxRetries) {
          throw error
        }
        const delayMs = RENAME_BACKOFF_MS[Math.min(attempt, RENAME_BACKOFF_MS.length - 1)] ?? 35
        sleepSync(delayMs)
      }
    }
    throw lastError
  } catch (error) {
    try {
      unlinkSync(tmpFile)
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error
  }
}

/**
 * Safely read and parse a JSON object from disk, returning `null` if missing or invalid.
 */
export function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

let cachedPackageVersion: string | null = null

/**
 * Read the plugin version from `package.json` once and cache it.
 */
export function readPackageVersion(): string {
  if (cachedPackageVersion !== null) {
    return cachedPackageVersion
  }
  try {
    const pkgPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'package.json',
    )
    const parsed = readJsonObjectSafe(pkgPath)
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim() !== '') {
      cachedPackageVersion = parsed.version.trim()
      return cachedPackageVersion
    }
  } catch {
    // Fall back when package.json cannot be read.
  }
  cachedPackageVersion = '1.0.0'
  return cachedPackageVersion
}
