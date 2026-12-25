import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareRuntime, resolveRuntime } from './config/runtime.js'
import { Config, type PluginConfig } from './config/schema.js'
import { loadBundledSkills, type SkillRegistration } from './skills/loader.js'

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

  try {
    writeFileSync(
      path.join(runtime.dataDir, 'plugin-status.json'),
      `${JSON.stringify(
        {
          updatedAt: new Date().toISOString(),
          serverName: runtime.serverName,
          matlabExeFound: runtime.matlabExe !== undefined,
          pipeName: runtime.pipeName,
          skillsCount: skills.length,
          skillNames: skills.map(skill => skill.name),
          skillsDir: runtime.skillsDir,
          dataDir: runtime.dataDir,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
  } catch {
    // Diagnostics are best-effort and must never prevent plugin loading.
  }
}
