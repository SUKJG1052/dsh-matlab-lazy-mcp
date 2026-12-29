import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { atomicWriteFileSync } from '../utils/atomic-fs.js'

/**
 * Stage `matlab_mcp_shared_boot.m` into the mutable data directory (`<dataDir>/boot/`).
 *
 * MATLAB's `run()` rejects paths below any directory beginning with `@` (such as
 * scoped npm packages under `node_modules/@scope`). Staging outside the package
 * directory keeps the bundle immutable and avoids `@`-directory errors.
 */
export function stageBootScript(sourceBootScript: string, bootDir: string): string {
  mkdirSync(bootDir, { recursive: true })
  const target = path.join(bootDir, 'matlab_mcp_shared_boot.m')
  if (path.resolve(sourceBootScript).toLowerCase() === path.resolve(target).toLowerCase()) {
    return target
  }
  const sourceContent = readFileSync(sourceBootScript)
  if (existsSync(target)) {
    try {
      const existing = readFileSync(target)
      if (existing.equals(sourceContent)) {
        return target
      }
    } catch {
      // Fall through and overwrite.
    }
  }
  atomicWriteFileSync(target, sourceContent)
  return target
}
