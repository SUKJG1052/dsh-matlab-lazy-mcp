import Schema from '@deepseek-ai/schemastery'

export const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
export const MAX_TIMEOUT_MS = 2_147_483_647

export const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  serverName: 'matlab',
  idleTimeoutSeconds: 120,
  tmpMaxSizeMiB: 128,
  toolCallTimeoutMs: 600_000,
  startupTimeoutMs: 180_000,
})

export interface PluginConfig {
  serverName?: string
  idleTimeoutSeconds?: number
  tmpMaxSizeMiB?: number
  toolCallTimeoutMs?: number
  startupTimeoutMs?: number
  matlabExe?: string
  workspace?: string
  dataDir?: string
  artifactsDir?: string
}

/**
 * Editable configuration schema for the Host plugin.
 *
 * Enforces types, defaults, regex naming rules, and positive-integer timeout
 * bounds upfront so DSH can render the settings form and reject invalid values
 * before runtime.
 */
export const Config = Schema.object({
  serverName: Schema.string()
    .pattern(SERVER_NAME_PATTERN)
    .default(DEFAULT_RUNTIME_CONFIG.serverName),
  idleTimeoutSeconds: Schema.number()
    .min(0)
    .default(DEFAULT_RUNTIME_CONFIG.idleTimeoutSeconds),
  tmpMaxSizeMiB: Schema.number()
    .min(0)
    .default(DEFAULT_RUNTIME_CONFIG.tmpMaxSizeMiB),
  toolCallTimeoutMs: Schema.natural()
    .min(1)
    .max(MAX_TIMEOUT_MS)
    .default(DEFAULT_RUNTIME_CONFIG.toolCallTimeoutMs),
  startupTimeoutMs: Schema.natural()
    .min(1)
    .max(MAX_TIMEOUT_MS)
    .default(DEFAULT_RUNTIME_CONFIG.startupTimeoutMs),
  matlabExe: Schema.string(),
  workspace: Schema.string(),
  dataDir: Schema.string(),
  artifactsDir: Schema.string(),
})
