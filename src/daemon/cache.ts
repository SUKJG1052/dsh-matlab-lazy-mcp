import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const CACHE_VERSION = 3

export const GATEWAY_CACHEABLE_METHODS = new Set<string>([
  'initialize',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
])

export interface CacheEntry {
  method: string
  protocol?: string
  paramsKey?: string
  result: unknown
  updatedAt?: string
}

interface PersistedCacheFile {
  version: number
  fingerprint: string
  entries: CacheEntry[]
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeValue(item))
  }
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    const entry = record[key]
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry)
    }
  }
  return sorted
}

export function canonicalParamsKey(params: unknown): string {
  if (params === undefined || params === null) {
    return '{}'
  }
  try {
    return JSON.stringify(canonicalizeValue(params))
  } catch {
    return '{}'
  }
}

function extractExtensionFiles(serverArgs: string[]): string[] {
  const files: string[] = []
  for (let i = 0; i < serverArgs.length; i += 1) {
    const arg = serverArgs[i]!
    if (arg.startsWith('--extension-file=')) {
      const value = arg.slice('--extension-file='.length).trim()
      if (value) files.push(value)
    } else if (arg === '--extension-file' && i + 1 < serverArgs.length) {
      const next = serverArgs[i + 1]!.trim()
      if (next) files.push(next)
      i += 1
    }
  }
  return files
}

function fileFingerprintPart(filePath: string): Record<string, unknown> {
  const resolved = path.resolve(filePath)
  try {
    const info = statSync(resolved)
    return {
      path: resolved.toLowerCase(),
      size: info.size,
      mtimeMs: info.mtimeMs,
    }
  } catch {
    return {
      path: resolved.toLowerCase(),
      missing: true,
    }
  }
}

/**
 * Compute a SHA-256 fingerprint over `serverExe` and every `--extension-file=`
 * manifest (path, size, mtimeMs) so upgrades automatically invalidate stale cache.
 */
export function computeCacheFingerprint(serverExe: string, serverArgs: string[]): string {
  const payload = {
    serverExe: fileFingerprintPart(serverExe),
    extensionFiles: extractExtensionFiles(serverArgs).map(fileFingerprintPart),
  }
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex')
}

export interface FindCacheOptions {
  protocol?: string
  paramsKey?: string
}

/**
 * Memory + disk JSON-RPC discovery cache (`<stateDir>/gateway-cache.json`, v3).
 *
 * Uses atomic temp-file + rename persistence and always cleans up the temp file
 * on failure so `.tmp` files never accumulate.
 */
export class DiscoveryCache {
  readonly stateDir: string
  readonly cacheFile: string
  readonly fingerprint: string
  private entries: CacheEntry[] = []

  constructor(stateDir: string, fingerprint: string) {
    this.stateDir = stateDir
    this.cacheFile = path.join(stateDir, 'gateway-cache.json')
    this.fingerprint = fingerprint
    this.load()
  }

  paramsKey(params: unknown): string {
    return canonicalParamsKey(params)
  }

  find(method: string, options: FindCacheOptions = {}): CacheEntry | undefined {
    const { protocol, paramsKey } = options
    if (method === 'initialize') {
      if (protocol !== undefined && protocol !== '') {
        return this.entries.find(
          entry => entry.method === 'initialize' && entry.protocol === protocol,
        )
      }
      return this.entries.find(entry => entry.method === 'initialize')
    }

    const targetParamsKey = paramsKey ?? '{}'
    if (protocol !== undefined && protocol !== '') {
      const exact = this.entries.find(
        entry =>
          entry.method === method
          && (entry.paramsKey ?? '{}') === targetParamsKey
          && entry.protocol === protocol,
      )
      if (exact) return exact
      // Fallback to protocol-agnostic entry if stored without protocol.
      return this.entries.find(
        entry =>
          entry.method === method
          && (entry.paramsKey ?? '{}') === targetParamsKey
          && !entry.protocol,
      )
    }

    return this.entries.find(
      entry => entry.method === method && (entry.paramsKey ?? '{}') === targetParamsKey,
    )
  }

  put(entry: CacheEntry): void {
    const normalized: CacheEntry = {
      method: entry.method,
      ...(entry.protocol !== undefined && entry.protocol !== '' ? { protocol: entry.protocol } : {}),
      paramsKey: entry.paramsKey ?? '{}',
      result: entry.result,
      updatedAt: entry.updatedAt ?? new Date().toISOString(),
    }

    const index = this.entries.findIndex(existing => {
      if (existing.method !== normalized.method) return false
      if (existing.method === 'initialize') {
        return (existing.protocol ?? '') === (normalized.protocol ?? '')
      }
      return (
        (existing.paramsKey ?? '{}') === (normalized.paramsKey ?? '{}')
        && (existing.protocol ?? '') === (normalized.protocol ?? '')
      )
    })

    if (index >= 0) {
      this.entries[index] = normalized
    } else {
      this.entries.push(normalized)
    }

    this.save()
  }

  hasCore(protocol: string): boolean {
    const hasInit = this.find('initialize', protocol ? { protocol } : {}) !== undefined
    if (!hasInit) return false
    const hasTools = this.find('tools/list', {
      ...(protocol ? { protocol } : {}),
      paramsKey: '{}',
    }) !== undefined
    return hasTools
  }

  size(): number {
    return this.entries.length
  }

  clear(): void {
    this.entries = []
    this.save()
  }

  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.cacheFile, 'utf8')) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        this.entries = []
        return
      }
      const parsed = raw as Partial<PersistedCacheFile>
      if (
        parsed.version !== CACHE_VERSION
        || parsed.fingerprint !== this.fingerprint
        || !Array.isArray(parsed.entries)
      ) {
        this.entries = []
        return
      }
      this.entries = parsed.entries.filter(
        (item): item is CacheEntry =>
          Boolean(item)
          && typeof item === 'object'
          && typeof (item as CacheEntry).method === 'string'
          && Object.prototype.hasOwnProperty.call(item, 'result'),
      )
    } catch {
      this.entries = []
    }
  }

  private save(): void {
    const tmpFile = `${this.cacheFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      mkdirSync(this.stateDir, { recursive: true })
      const payload: PersistedCacheFile = {
        version: CACHE_VERSION,
        fingerprint: this.fingerprint,
        entries: this.entries,
      }
      writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      renameSync(tmpFile, this.cacheFile)
    } catch {
      try {
        unlinkSync(tmpFile)
      } catch {
        // Best-effort cleanup of temp file.
      }
    }
  }
}
