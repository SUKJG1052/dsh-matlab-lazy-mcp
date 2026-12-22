import path from 'node:path'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_RUNTIME_CONFIG, prepareRuntime, resolveRuntime } from './lib/runtime.js'
import { loadBundledSkills } from './lib/skills.js'

export const name = 'matlab-lazy-mcp'
export const inject = ['mcpManager', 'skills']

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))

/**
 * Editable configuration schema for the Host plugin.
 *
 * Types, defaults and numeric bounds are declared here so DSH can render the
 * settings form and reject impossible values at write time. Filesystem
 * existence and the positive-integer requirement for the two timeout keys stay
 * in `resolveRuntime`, which repeats the range checks and refuses wrong types
 * instead of coercing; the real timeout is also capped again by DSH's MCP
 * manager (MAX_TIMER_DELAY_MS).
 */
export const Config = Schema.object({
  serverName: Schema.string().default(DEFAULT_RUNTIME_CONFIG.serverName),
  idleTimeoutSeconds: Schema.number().min(0).default(DEFAULT_RUNTIME_CONFIG.idleTimeoutSeconds),
  tmpMaxSizeMiB: Schema.number().min(0).default(DEFAULT_RUNTIME_CONFIG.tmpMaxSizeMiB),
  toolCallTimeoutMs: Schema.number().min(1).max(2147483647).default(DEFAULT_RUNTIME_CONFIG.toolCallTimeoutMs),
  startupTimeoutMs: Schema.number().min(1).max(2147483647).default(DEFAULT_RUNTIME_CONFIG.startupTimeoutMs),
  pythonPath: Schema.string(),
  matlabExe: Schema.string(),
  workspace: Schema.string(),
  dataDir: Schema.string(),
  artifactsDir: Schema.string(),
})

/**
 * Register the official MATLAB MCP Server through DSH's MCP manager and publish
 * the bundled MathWorks skills through DSH's skill registry.
 */
export function apply(ctx, config = {}) {
  const runtime = resolveRuntime({ config, pluginDir: PLUGIN_DIR })
  prepareRuntime(runtime)

  ctx.mcpManager.register(runtime.serverName, runtime.entry)
  const skills = loadBundledSkills(runtime.skillsDir)
  for (const skill of skills) ctx.skills.register(skill)
  try {
    writeFileSync(
      path.join(runtime.dataDir, 'plugin-status.json'),
      `${JSON.stringify({
        updatedAt: new Date().toISOString(),
        serverName: runtime.serverName,
        matlabExeFound: runtime.matlabExe !== undefined,
        skillsCount: skills.length,
        skillNames: skills.map(skill => skill.name),
        skillsDir: runtime.skillsDir,
        dataDir: runtime.dataDir,
      }, null, 2)}\n`,
      'utf8',
    )
  } catch {
    // Diagnostics are best-effort and must never prevent the MCP server from loading.
  }

}
