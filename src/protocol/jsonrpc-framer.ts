/**
 * Line-based JSON-RPC framing with zero-deserialization top-level field
 * inspection and byte-range ID rewriting for large (> 1 MiB) payloads.
 */

export const FULL_JSON_DECODE_LIMIT_BYTES = 1024 * 1024
export const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024

export type JsonRpcId = string | number | null

export interface JsonRpcMetadata {
  hasId: boolean
  id: JsonRpcId | undefined
  idStart: number
  idEnd: number
  hasMethod: boolean
  method: string | undefined
  hasResult: boolean
  hasError: boolean
}

const BYTE_SPACE = 0x20
const BYTE_TAB = 0x09
const BYTE_CR = 0x0d
const BYTE_LF = 0x0a
const BYTE_QUOTE = 0x22
const BYTE_BACKSLASH = 0x5c
const BYTE_COMMA = 0x2c
const BYTE_COLON = 0x3a
const BYTE_LBRACE = 0x7b
const BYTE_RBRACE = 0x7d
const BYTE_LBRACKET = 0x5b
const BYTE_RBRACKET = 0x5d

function isJsonWs(byte: number): boolean {
  return byte === BYTE_SPACE || byte === BYTE_TAB || byte === BYTE_CR || byte === BYTE_LF
}

function skipWs(buf: Buffer, start: number): number {
  let i = start
  const n = buf.length
  while (i < n && isJsonWs(buf[i]!)) i += 1
  return i
}

/** Return index just past the JSON string starting at `start`, or -1 if invalid. */
function skipJsonString(buf: Buffer, start: number): number {
  const n = buf.length
  if (start >= n || buf[start] !== BYTE_QUOTE) return -1
  let i = start + 1
  while (i < n) {
    const quote = buf.indexOf(BYTE_QUOTE, i)
    if (quote < 0) return -1
    // Count consecutive backslashes immediately before `quote`.
    // Even count => quote is unescaped (end of string); odd count => escaped quote.
    let slashes = 0
    let k = quote - 1
    while (k >= i && buf[k] === BYTE_BACKSLASH) {
      slashes += 1
      k -= 1
    }
    if ((slashes & 1) === 0) return quote + 1
    i = quote + 1
  }
  return -1
}

/** Return index just past one JSON value starting at `start`, or -1 if invalid. */
function skipJsonValue(buf: Buffer, start: number): number {
  const n = buf.length
  let i = skipWs(buf, start)
  if (i >= n) return -1
  const first = buf[i]!
  if (first === BYTE_QUOTE) {
    return skipJsonString(buf, i)
  }
  if (first === BYTE_LBRACE || first === BYTE_LBRACKET) {
    const stack: number[] = [first === BYTE_LBRACE ? BYTE_RBRACE : BYTE_RBRACKET]
    i += 1
    while (i < n && stack.length > 0) {
      const ch = buf[i]!
      if (ch === BYTE_QUOTE) {
        const end = skipJsonString(buf, i)
        if (end < 0) return -1
        i = end
        continue
      }
      if (ch === BYTE_LBRACE) {
        stack.push(BYTE_RBRACE)
      } else if (ch === BYTE_LBRACKET) {
        stack.push(BYTE_RBRACKET)
      } else if (ch === BYTE_RBRACE || ch === BYTE_RBRACKET) {
        if (ch !== stack[stack.length - 1]) return -1
        stack.pop()
      }
      i += 1
    }
    return stack.length === 0 ? i : -1
  }
  // Atom: number, true, false, null
  const atomStart = i
  while (i < n) {
    const ch = buf[i]!
    if (isJsonWs(ch) || ch === BYTE_COMMA || ch === BYTE_RBRACE || ch === BYTE_RBRACKET) {
      break
    }
    i += 1
  }
  return i > atomStart ? i : -1
}

function decodeSmallJsonToken(token: Buffer): unknown {
  try {
    return JSON.parse(token.toString('utf8'))
  } catch {
    return Symbol.for('invalid')
  }
}

const INVALID_TOKEN = Symbol.for('invalid')

/**
 * Scan top-level JSON-RPC object fields directly on a Buffer without
 * deserializing large `result` / `params` payloads.
 *
 * Also records exact `[idStart, idEnd)` byte offsets of the `"id"` value so
 * the daemon can rewrite IDs for multi-session multiplexing without parsing
 * multi-megabyte responses.
 */
export function peekJsonRpcFields(raw: Buffer): JsonRpcMetadata | null {
  const n = raw.length
  let start = 0
  if (n >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    start = 3
  }
  let i = skipWs(raw, start)
  if (i >= n || raw[i] !== BYTE_LBRACE) return null
  i += 1

  let hasId = false
  let id: JsonRpcId | undefined = undefined
  let idStart = -1
  let idEnd = -1
  let hasMethod = false
  let method: string | undefined = undefined
  let hasResult = false
  let hasError = false
  let expectEntry = false

  while (i < n) {
    i = skipWs(raw, i)
    if (i >= n) return null
    const ch = raw[i]!
    if (ch === BYTE_RBRACE) {
      if (expectEntry) return null
      i += 1
      break
    }
    if (ch !== BYTE_QUOTE) return null
    expectEntry = false

    const keyEnd = skipJsonString(raw, i)
    if (keyEnd < 0) return null
    const keySlice = raw.subarray(i, keyEnd)
    // Reject escaped keys in fast-path; caller may fall back to JSON.parse.
    if (keySlice.includes(BYTE_BACKSLASH)) return null
    const key = keySlice.subarray(1, keySlice.length - 1).toString('utf8')

    i = skipWs(raw, keyEnd)
    if (i >= n || raw[i] !== BYTE_COLON) return null
    i = skipWs(raw, i + 1)

    const valueStart = i
    const valueEnd = skipJsonValue(raw, valueStart)
    if (valueEnd < 0) return null
    i = valueEnd

    if (key === 'id') {
      const token = raw.subarray(valueStart, valueEnd)
      const parsed = decodeSmallJsonToken(token)
      if (parsed === INVALID_TOKEN) return null
      if (parsed !== null && typeof parsed !== 'string' && typeof parsed !== 'number') {
        return null
      }
      hasId = true
      id = parsed as JsonRpcId
      idStart = valueStart
      idEnd = valueEnd
    } else if (key === 'method') {
      const token = raw.subarray(valueStart, valueEnd)
      const parsed = decodeSmallJsonToken(token)
      if (typeof parsed === 'string') {
        hasMethod = true
        method = parsed
      }
    } else if (key === 'result') {
      hasResult = true
    } else if (key === 'error') {
      hasError = true
    }

    i = skipWs(raw, i)
    if (i >= n) return null
    if (raw[i] === BYTE_COMMA) {
      expectEntry = true
      i += 1
      continue
    }
    if (raw[i] === BYTE_RBRACE) {
      i += 1
      break
    }
    return null
  }

  i = skipWs(raw, i)
  if (i !== n) return null

  return {
    hasId,
    id,
    idStart,
    idEnd,
    hasMethod,
    method,
    hasResult,
    hasError,
  }
}

/**
 * Extract JSON-RPC metadata from one line Buffer.
 * - Below 1 MiB: uses native JSON.parse and records byte offsets via peek if needed.
 * - At or above 1 MiB: uses byte-level `peekJsonRpcFields` so huge payloads are
 *   never materialized on the V8 heap.
 */
export function inspectMessageMetadata(raw: Buffer): JsonRpcMetadata | null {
  if (raw.length >= FULL_JSON_DECODE_LIMIT_BYTES) {
    const peeked = peekJsonRpcFields(raw)
    if (peeked !== null) return peeked
  } else {
    // Fast byte peek also gives us exact idStart/idEnd in one pass!
    const peeked = peekJsonRpcFields(raw)
    if (peeked !== null) return peeked
  }
  try {
    const parsed = JSON.parse(raw.toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    const hasId = Object.prototype.hasOwnProperty.call(record, 'id')
    const rawId = record.id
    const id =
      rawId === null || typeof rawId === 'string' || typeof rawId === 'number'
        ? rawId
        : undefined
    const method = typeof record.method === 'string' ? record.method : undefined
    return {
      hasId,
      id,
      idStart: -1,
      idEnd: -1,
      hasMethod: method !== undefined,
      method,
      hasResult: Object.prototype.hasOwnProperty.call(record, 'result'),
      hasError: Object.prototype.hasOwnProperty.call(record, 'error'),
    }
  } catch {
    return null
  }
}

/**
 * Rewrite only the top-level `"id"` value in a raw JSON-RPC line Buffer.
 * Uses zero-deserialization byte slicing when byte offsets are available,
 * falling back to JSON parse/stringify only if offsets were not located.
 */
export function rewriteMessageId(
  raw: Buffer,
  metadata: JsonRpcMetadata,
  replacementId: JsonRpcId,
): Buffer {
  const encodedId = Buffer.from(JSON.stringify(replacementId), 'utf8')
  if (metadata.idStart >= 0 && metadata.idEnd >= metadata.idStart) {
    return Buffer.concat([
      raw.subarray(0, metadata.idStart),
      encodedId,
      raw.subarray(metadata.idEnd),
    ])
  }
  const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
  parsed.id = replacementId
  return Buffer.from(JSON.stringify(parsed), 'utf8')
}

export function decodeJsonObject(raw: Buffer): Record<string, unknown> | null {
  try {
    const text = raw.toString('utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export function serializeJsonRpcLine(payload: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8')
}

export function jsonRpcIdKey(id: unknown): string {
  try {
    return JSON.stringify(id)
  } catch {
    return String(id)
  }
}

export interface LineFramerOptions {
  maxLineBytes?: number
  onOverflow?: (droppedBytes: number) => void
}

/**
 * Incremental newline-delimited Buffer framer.
 * Avoids quadratic buffer copies when receiving large multi-chunk lines and
 * discards oversized lines cleanly without exhausting memory.
 */
export class LineFramer {
  private readonly pendingChunks: Buffer[] = []
  private readonly onLine: (line: Buffer) => void
  private readonly maxLineBytes: number
  private readonly onOverflow?: (droppedBytes: number) => void
  private pendingBytes = 0
  private droppingOverflowLine = false
  private droppedBytes = 0

  constructor(onLine: (line: Buffer) => void, options: LineFramerOptions = {}) {
    this.onLine = onLine
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    this.onOverflow = options.onOverflow
  }

  push(chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length) {
      const nl = chunk.indexOf(BYTE_LF, offset)
      if (this.droppingOverflowLine) {
        if (nl < 0) {
          this.droppedBytes += chunk.length - offset
          return
        }
        this.droppedBytes += nl - offset
        const totalDropped = this.droppedBytes
        this.droppingOverflowLine = false
        this.droppedBytes = 0
        this.onOverflow?.(totalDropped)
        offset = nl + 1
        continue
      }

      if (nl < 0) {
        const segment = offset === 0 ? chunk : chunk.subarray(offset)
        if (this.pendingBytes + segment.length > this.maxLineBytes) {
          this.droppedBytes = this.pendingBytes + segment.length
          this.pendingChunks.length = 0
          this.pendingBytes = 0
          this.droppingOverflowLine = true
          return
        }
        this.pendingChunks.push(segment)
        this.pendingBytes += segment.length
        return
      }

      const tail = chunk.subarray(offset, nl)
      if (this.pendingBytes + tail.length > this.maxLineBytes) {
        const totalDropped = this.pendingBytes + tail.length
        this.pendingChunks.length = 0
        this.pendingBytes = 0
        this.onOverflow?.(totalDropped)
        offset = nl + 1
        continue
      }

      let line: Buffer
      if (this.pendingChunks.length === 0) {
        line = tail
      } else {
        this.pendingChunks.push(tail)
        line = Buffer.concat(this.pendingChunks)
        this.pendingChunks.length = 0
        this.pendingBytes = 0
      }
      if (line.length > 0 && line[line.length - 1] === BYTE_CR) {
        line = line.subarray(0, line.length - 1)
      }
      if (!isWhitespaceOnly(line)) {
        this.onLine(line)
      }
      offset = nl + 1
    }
  }

  flush(): void {
    if (this.droppingOverflowLine) {
      const totalDropped = this.droppedBytes
      this.droppingOverflowLine = false
      this.droppedBytes = 0
      this.onOverflow?.(totalDropped)
      return
    }
    if (this.pendingChunks.length === 0) return
    let line = Buffer.concat(this.pendingChunks)
    this.pendingChunks.length = 0
    this.pendingBytes = 0
    if (line.length > 0 && line[line.length - 1] === BYTE_CR) {
      line = line.subarray(0, line.length - 1)
    }
    if (!isWhitespaceOnly(line)) {
      this.onLine(line)
    }
  }
}

function isWhitespaceOnly(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i += 1) {
    if (!isJsonWs(buf[i]!)) return false
  }
  return true
}
