import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareRuntime, resolveRuntime } from './config/runtime.js'
import { Config, type PluginConfig } from './config/schema.js'
import { loadBundledSkills, type SkillRegistration } from './skills/loader.js'
import { atomicWriteFileSync, readPackageVersion } from './utils/atomic-fs.js'

export const name = 'matlab-lazy-mcp'
export const inject = ['mcpManager', 'skills'] as const
export { Config }
export type { PluginConfig }

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export interface DshPluginContext {
  mcpManager: {
    register(serverName: string, entry: unknown): unknown
  }
  skills: {
    register(skill: SkillRegistration): unknown
  }
  logger?: {
    info?(...args: unknown[]): void
    warn?(...args: unknown[]): void
    error?(...args: unknown[]): void
  }
}

/**
 * Register the official MATLAB MCP Server (through the thin Node.js stdio
 * bridge + Named Pipe daemon) and publish the 18 bundled MathWorks skills.
 */
export function apply(ctx: DshPluginContext, config: PluginConfig = {}): void {
  const runtime = resolveRuntime({ config, pluginDir: PLUGIN_DIR })
  prepareRuntime(runtime)

  ctx.mcpManager.register(runtime.serverName, runtime.entry)
  const skills = loadBundledSkills(runtime.skillsDir)
  for (const skill of skills) {
    ctx.skills.register(skill)
  }

  if (runtime.configuredMatlabExeNotFound) {
    ctx.logger?.warn?.(
      `matlab-lazy-mcp: configured config.matlabExe was not found: ${runtime.configuredMatlabExeNotFound}. `
      + (runtime.matlabExe
        ? `Falling back to ${runtime.matlabExe} (${runtime.matlabExeSource}).`
        : 'MATLAB tool calls will fail until a valid matlab.exe path is configured.'),
    )
  }

  try {
    atomicWriteFileSync(
      path.join(runtime.dataDir, 'plugin-status.json'),
      `${JSON.stringify(
        {
          updatedAt: new Date().toISOString(),
          pluginVersion: readPackageVersion(),
          serverName: runtime.serverName,
          matlabExeFound: runtime.matlabExe !== undefined,
          matlabExeSource: runtime.matlabExeSource,
          ...(runtime.configuredMatlabExeNotFound !== undefined
            ? { configuredMatlabExeNotFound: runtime.configuredMatlabExeNotFound }
            : {}),
          pipeName: runtime.pipeName,
          skillsCount: skills.length,
          skillNames: skills.map(skill => skill.name),
          skillsDir: runtime.skillsDir,
          dataDir: runtime.dataDir,
        },
        null,
        2,
      )}\n`,
    )
  } catch {
    // Diagnostics are best-effort and must never prevent plugin loading.
  }
}
