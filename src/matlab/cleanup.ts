import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import path from 'node:path'
import { atomicWriteFileSync, sleep } from '../utils/atomic-fs.js'

export const TMP_RETENTION_MS = 6 * 60 * 60 * 1000
export const CLEANUP_STATUS_MAX_BYTES = 1024

export interface TreeUsage {
  bytes: number
  files: number
}

export interface CleanupTmpOptions {
  tmpDir: string
  maxMiB: number
  stateDir?: string
  allowWhileRunning?: boolean
  isMatlabRunning?: () => Promise<boolean> | boolean
  nowMs?: () => number
}

export interface CleanupTmpResult {
  limitBytes: number
  beforeBytes: number
  beforeFiles: number
  afterBytes: number
  afterFiles: number
  removedEntries: number
  failedEntries: number
  keptEntries: number
  cleaned: boolean
  skipped: string | null
}

/**
 * Compute logical byte size and file count under `root` without following symlinks.
 */
export function treeUsage(root: string): TreeUsage {
  let bytes = 0
  let files = 0
  if (!existsSync(root)) return { bytes, files }
  try {
    if (!lstatSync(root).isDirectory()) return { bytes, files }
  } catch {
    return { bytes, files }
  }

  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name)
      try {
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          stack.push(fullPath)
        } else {
          bytes += lstatSync(fullPath).size
          files += 1
        }
      } catch {
        continue
      }
    }
  }
  return { bytes, files }
}

function makeWritableRecursive(target: string): void {
  try {
    const info = lstatSync(target)
    if (info.isSymbolicLink()) return
    try {
      chmodSync(target, 0o666)
    } catch {
      // Best-effort.
    }
    if (info.isDirectory()) {
      for (const name of readdirSync(target)) {
        makeWritableRecursive(path.join(target, name))
      }
    }
  } catch {
    // Best-effort.
  }
}

/**
 * Best-effort removal of one file, symlink, or directory tree. Never follows links.
 */
export function removeEntry(target: string): boolean {
  let info
  try {
    info = lstatSync(target)
  } catch {
    return true
  }
  try {
    if (info.isSymbolicLink()) {
      try {
        unlinkSync(target)
      } catch {
        // Windows NTFS directory junctions can fail unlinkSync with EPERM;
        // rmdirSync removes only the reparse point without touching its target.
        rmdirSync(target)
      }
    } else if (info.isDirectory()) {
      try {
        rmSync(target, { recursive: true, force: true })
      } catch {
        makeWritableRecursive(target)
        rmSync(target, { recursive: true, force: true })
      }
    } else {
      try {
        unlinkSync(target)
      } catch {
        chmodSync(target, 0o666)
        unlinkSync(target)
      }
    }
  } catch {
    // Locked Windows files are left for a future cleanup pass.
  }
  try {
    lstatSync(target)
    return false
  } catch {
    return true
  }
}

/**
 * Overwrite the bounded single-line cleanup status file (<= 1 KiB, never appended).
 */
export function writeCleanupStatus(
  stateDir: string,
  reason: string,
  extra: Record<string, string | number | boolean | null> = {},
): void {
  const statusFile = path.join(stateDir, 'shared_matlab.cleanup.txt')
  const time = new Date().toISOString()
  const base: Record<string, string | number | boolean | null> = {
    reason: reason.slice(0, 256),
    skipped: reason.slice(0, 256),
    time,
  }
  for (const [k, v] of Object.entries(extra)) {
    const key = k.slice(0, 64)
    base[key] = typeof v === 'string' ? v.slice(0, 256) : v
  }

  let encoded = JSON.stringify(base)
  if (Buffer.byteLength(encoded, 'utf8') > CLEANUP_STATUS_MAX_BYTES) {
    encoded = JSON.stringify({
      reason: reason.slice(0, 256),
      skipped: reason.slice(0, 256),
      time,
    })
  }
  if (Buffer.byteLength(encoded, 'utf8') > CLEANUP_STATUS_MAX_BYTES) {
    encoded = JSON.stringify({ reason: reason.slice(0, 128) })
  }
  if (Buffer.byteLength(encoded, 'utf8') > CLEANUP_STATUS_MAX_BYTES) return

  try {
    atomicWriteFileSync(statusFile, encoded)
  } catch {
    // Diagnostics are best-effort.
  }
}

/**
 * Remove the official server's short-lived error-log directory with bounded retries.
 */
export async function removeEphemeralLogs(
  mcpLogsDir: string,
  attempts = 12,
  delayMs = 150,
): Promise<boolean> {
  const maxAttempts = Math.max(1, attempts)
  for (let i = 0; i < maxAttempts; i += 1) {
    if (removeEntry(mcpLogsDir)) return true
    if (i + 1 < maxAttempts) await sleep(delayMs)
  }
  return !existsSync(mcpLogsDir)
}

/** Remove legacy `<dataDir>/logs` directory if present. */
export function removeLegacyLogs(dataDir: string): boolean {
  return removeEntry(path.join(dataDir, 'logs'))
}

/**
 * Clean `<dataDir>/tmp` when total size exceeds `maxMiB`.
 *
 * Safety invariants:
 * - Never deletes while MATLAB is running (unless `allowWhileRunning` is explicitly
 *   passed after confirming MATLAB exited).
 * - Only removes top-level entries whose mtime is older than 6 hours
 *   (`TMP_RETENTION_MS`); younger entries are preserved.
 * - `maxMiB <= 0` disables cleanup.
 */
export async function cleanupTmpIfNeeded(options: CleanupTmpOptions): Promise<CleanupTmpResult> {
  const {
    tmpDir,
    maxMiB,
    stateDir,
    allowWhileRunning = false,
    isMatlabRunning,
    nowMs = Date.now,
  } = options

  const before = treeUsage(tmpDir)
  const limitBytes = maxMiB > 0 && Number.isFinite(maxMiB) ? Math.floor(maxMiB * 1024 * 1024) : 0
  const result: CleanupTmpResult = {
    limitBytes,
    beforeBytes: before.bytes,
    beforeFiles: before.files,
    afterBytes: before.bytes,
    afterFiles: before.files,
    removedEntries: 0,
    failedEntries: 0,
    keptEntries: 0,
    cleaned: false,
    skipped: null,
  }

  if (!allowWhileRunning && isMatlabRunning && (await isMatlabRunning())) {
    result.skipped = 'matlab-running'
    if (stateDir) writeCleanupStatus(stateDir, 'matlab-running', { phase: 'cleanup' })
    return result
  }

  if (limitBytes <= 0 || before.bytes <= limitBytes) {
    return result
  }

  let names: string[] = []
  try {
    names = readdirSync(tmpDir)
  } catch {
    return result
  }

  const now = nowMs()
  for (const name of names) {
    const entry = path.join(tmpDir, name)
    let mtimeMs: number
    try {
      mtimeMs = lstatSync(entry).mtimeMs
    } catch {
      result.keptEntries += 1
      continue
    }
    if (now - mtimeMs <= TMP_RETENTION_MS) {
      result.keptEntries += 1
      continue
    }
    if (removeEntry(entry)) {
      result.removedEntries += 1
    } else if (existsSync(entry)) {
      result.failedEntries += 1
    }
  }

  const after = treeUsage(tmpDir)
  result.afterBytes = after.bytes
  result.afterFiles = after.files
  result.cleaned = after.bytes < before.bytes
  return result
}
