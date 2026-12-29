import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_RUNTIME_CONFIG,
  MAX_TIMEOUT_MS,
  SERVER_NAME_PATTERN,
  type PluginConfig,
} from './schema.js'

/**
 * Longest `--log-folder` the official server can use on Windows.
 * It binds an `AF_UNIX` watchdog socket (`watchdog-<id>.sock`) inside
 * `--log-folder`, and Windows rejects the bind once the folder exceeds 80 chars.
 */
export const LOG_FOLDER_MAX_PATH = 80

export interface StdioServerEntry {
  transport: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  toolCallTimeoutMs: number
  startupTimeoutMs: number
}

export type MatlabExeSource =
  | 'config'
  | 'env'
  | 'matlab-root'
  | 'path'
  | 'program-files'
  | 'missing'

export interface MatlabRelease {
  year: number
  half: 0 | 1
}

export interface ResolvedRuntime {
  serverName: string
  idleTimeoutSeconds: number
  tmpMaxSizeMiB: number
  toolCallTimeoutMs: number
  startupTimeoutMs: number
  pluginDir: string
  bridgeScript: string
  daemonScript: string
  bootScript: string
  skillsDir: string
  artifactsDir: string
  serverExe: string
  nodePath: string
  matlabExe: string | undefined
  matlabExeSource: MatlabExeSource
  matlabExeMissing: boolean
  configuredMatlabExeNotFound?: string
  workspace: string
  dataDir: string
  pipeName: string
  mcpLogsDir: string
  stateDir: string
  tmpDir: string
  bootDir: string
  extensionFiles: string[]
  directories: string[]
  entry: StdioServerEntry
}

export interface ResolveRuntimeOptions {
  config?: PluginConfig | Record<string, unknown>
  pluginDir: string
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>
  homedir?: string
  nodePath?: string
}

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

function firstFile(candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (candidate && isFile(candidate)) return path.normalize(candidate)
  }
  return undefined
}

function firstDirectory(candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (candidate && isDirectory(candidate)) return path.normalize(candidate)
  }
  return undefined
}

function envPath(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  name: string,
): string | undefined {
  const value = env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function pathsFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  name: string,
): string[] {
  const raw = env[name] ?? (name === 'PATH' ? env.Path : undefined) ?? ''
  return raw
    .split(path.delimiter)
    .map(entry => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

function findOnPath(
  executable: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string | undefined {
  for (const directory of pathsFromEnv(env, 'PATH')) {
    const candidate = path.join(directory, executable)
    if (isFile(candidate)) return candidate
  }
  return undefined
}

const MATLAB_RELEASE_PATTERN = /^R(\d{4})([ab])$/i

export function parseMatlabRelease(folderName: string): MatlabRelease | null {
  const match = MATLAB_RELEASE_PATTERN.exec(folderName)
  if (!match) return null
  const year = Number(match[1])
  if (!Number.isInteger(year)) return null
  const half: 0 | 1 = match[2]!.toLowerCase() === 'b' ? 1 : 0
  return { year, half }
}

/**
 * Scan `<ProgramFiles>\MATLAB\R20*` (and `<ProgramFiles(x86)>\MATLAB\R20*`)
 * only when those env vars are explicitly present in `env`.
 * Prefers releases `>= R2023a` (required by `--matlab-session-mode=existing`),
 * sorted descending by `(year, half)`.
 */
export function discoverMatlabInProgramFiles(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string | undefined {
  const roots = [envPath(env, 'ProgramFiles'), envPath(env, 'ProgramFiles(x86)')].filter(
    (entry): entry is string => entry !== undefined,
  )
  const candidates: Array<{ exe: string; release: MatlabRelease }> = []

  for (const root of roots) {
    const matlabParent = path.join(root, 'MATLAB')
    if (!isDirectory(matlabParent)) continue
    let entries
    try {
      entries = readdirSync(matlabParent, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const release = parseMatlabRelease(entry.name)
      if (!release) continue
      const exe = path.join(matlabParent, entry.name, 'bin', 'matlab.exe')
      if (isFile(exe)) {
        candidates.push({ exe: path.normalize(exe), release })
      }
    }
  }

  if (candidates.length === 0) return undefined

  candidates.sort((left, right) => {
    if (left.release.year !== right.release.year) {
      return right.release.year - left.release.year
    }
    return right.release.half - left.release.half
  })

  const supported = candidates.find(item => item.release.year >= 2023)
  return (supported ?? candidates[0])!.exe
}

function configuredPath(
  value: unknown,
  label: string,
  pluginDir: string,
  homedir: string,
): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new TypeError(`matlab-lazy-mcp: ${label} must be a path string`)
  }
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const expanded = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')
    ? path.join(homedir, trimmed.slice(1))
    : trimmed
  return path.resolve(path.isAbsolute(expanded) ? expanded : path.join(pluginDir, expanded))
}

function numberSetting(
  config: Record<string, unknown>,
  label: keyof typeof DEFAULT_RUNTIME_CONFIG,
  options: { integer?: boolean; positive?: boolean; max?: number } = {},
): number {
  const { integer = false, positive = false, max } = options
  const value = config[label]
  if (value === undefined || value === null) return DEFAULT_RUNTIME_CONFIG[label] as number
  const expectation = `${positive ? 'positive' : 'non-negative'} ${integer ? 'integer' : 'number'}`
  if (typeof value !== 'number') {
    throw new TypeError(`matlab-lazy-mcp: ${label} must be a ${expectation} (got ${typeof value})`)
  }
  if (
    !Number.isFinite(value)
    || (positive ? value <= 0 : value < 0)
    || (integer && !Number.isInteger(value))
    || (max !== undefined && value > max)
  ) {
    throw new RangeError(`matlab-lazy-mcp: ${label} must be a ${expectation}`)
  }
  return value
}

/**
 * Directories the plugin deletes from (`tmp/`, `logs/`, `mcp-error-logs/`) must
 * never be a shared location or the installed plugin package itself.
 */
function assertDedicatedDataDir(
  dataDir: string,
  packageDir: string,
  homedir: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string {
  const resolved = path.resolve(dataDir)
  const resolvedLower = resolved.toLowerCase()
  const windir = envPath(env, 'WINDIR') ?? envPath(env, 'SystemRoot')
  const forbidden = new Map<string, string | undefined>([
    ['a drive or share root', path.parse(resolved).root],
    ['the user home directory', path.resolve(homedir)],
    ['the Windows directory', windir],
    ['the Program Files directory', envPath(env, 'ProgramFiles')],
    ['the Program Files (x86) directory', envPath(env, 'ProgramFiles(x86)')],
    ['the AppData directory', envPath(env, 'APPDATA')],
    ['the LocalAppData directory', envPath(env, 'LOCALAPPDATA')],
    ['the DSH home directory', envPath(env, 'DSH_HOME')],
    ['the installed plugin package directory', path.resolve(packageDir)],
  ])
  for (const [label, candidate] of forbidden) {
    if (candidate && path.resolve(candidate).toLowerCase() === resolvedLower) {
      throw new Error(
        `matlab-lazy-mcp: dataDir must be a dedicated directory, not ${label}: ${resolved}. `
        + 'Choose a new or empty directory such as %DSH_HOME%\\matlab-lazy-mcp.',
      )
    }
  }
  if (windir) {
    const windirResolved = path.resolve(windir).toLowerCase()
    const windirPrefix = windirResolved.endsWith(path.sep)
      ? windirResolved
      : `${windirResolved}${path.sep}`
    if (resolvedLower.startsWith(windirPrefix)) {
      throw new Error(
        `matlab-lazy-mcp: dataDir must be a dedicated directory, not inside the Windows directory: ${resolved}. `
        + 'Choose a new or empty directory such as %DSH_HOME%\\matlab-lazy-mcp.',
      )
    }
  }
  return resolved
}

/**
 * Validate the 80-byte Windows `AF_UNIX` socket path limit for
 * `--log-folder` upfront at config resolution time.
 */
export function assertLogFolderLength(mcpLogsDir: string): void {
  const charLen = mcpLogsDir.length
  const byteLen = Buffer.byteLength(mcpLogsDir, 'utf8')
  const effectiveLen = Math.max(charLen, byteLen)
  if (effectiveLen > LOG_FOLDER_MAX_PATH) {
    const detail = byteLen > charLen
      ? `${charLen} characters (${byteLen} UTF-8 bytes)`
      : `${charLen} characters`
    throw new RangeError(
      `matlab-lazy-mcp: log folder path is too long for the official server: `
      + `${mcpLogsDir} is ${detail}, the limit is ${LOG_FOLDER_MAX_PATH} `
      + '(its watchdog socket must fit the Windows AF_UNIX path limit). '
      + `Set config.dataDir to a shorter directory so that <dataDir>${path.sep}mcp-error-logs `
      + `stays within ${LOG_FOLDER_MAX_PATH} bytes.`,
    )
  }
}

/**
 * Derive a deterministic Windows Named Pipe path isolated per normalized `dataDir`.
 */
export function computePipeName(dataDir: string): string {
  const normalized = path.resolve(dataDir).toLowerCase()
  const hash = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
  return `\\\\.\\pipe\\dsh-matlab-lazy-${hash}`
}

/**
 * Resolve all plugin paths, Named Pipe identity, and DSH stdio entry.
 *
 * Pure TypeScript / Node.js v2 runtime: zero external Python dependency,
 * reuses the host Node.js runtime (`process.execPath`), and validates path
 * constraints upfront before any process is launched.
 */
export function resolveRuntime({
  config = {},
  pluginDir,
  env = process.env,
  homedir = os.homedir(),
  nodePath = process.execPath,
}: ResolveRuntimeOptions): ResolvedRuntime {
  if (process.platform !== 'win32') {
    throw new Error('matlab-lazy-mcp: this release supports Windows only')
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('matlab-lazy-mcp: config must be an object')
  }

  const rawConfig = config as Record<string, unknown>
  const packageDir = path.resolve(pluginDir)
  const bridgeScript = path.join(packageDir, 'dist', 'bridge', 'stdio-bridge.js')
  const daemonScript = path.join(packageDir, 'dist', 'daemon', 'main.js')
  const bootScript = path.join(packageDir, 'launcher', 'matlab_mcp_shared_boot.m')
  const skillsDir = path.join(packageDir, 'skills')

  for (const [label, target] of [
    ['stdio bridge', bridgeScript],
    ['daemon entry', daemonScript],
    ['MATLAB boot script', bootScript],
    ['skills directory', skillsDir],
  ] as const) {
    if (!existsSync(target)) {
      throw new Error(`matlab-lazy-mcp: packaged ${label} is missing: ${target}`)
    }
  }

  const rawServerName = rawConfig.serverName ?? DEFAULT_RUNTIME_CONFIG.serverName
  if (typeof rawServerName !== 'string') {
    throw new TypeError('matlab-lazy-mcp: serverName must be a string')
  }
  const serverName = rawServerName.trim()
  if (!SERVER_NAME_PATTERN.test(serverName)) {
    throw new Error('matlab-lazy-mcp: serverName must match [A-Za-z0-9_-]{1,32}')
  }

  const idleTimeoutSeconds = numberSetting(rawConfig, 'idleTimeoutSeconds')
  const tmpMaxSizeMiB = numberSetting(rawConfig, 'tmpMaxSizeMiB')
  const toolCallTimeoutMs = numberSetting(rawConfig, 'toolCallTimeoutMs', {
    integer: true,
    positive: true,
    max: MAX_TIMEOUT_MS,
  })
  const startupTimeoutMs = numberSetting(rawConfig, 'startupTimeoutMs', {
    integer: true,
    positive: true,
    max: MAX_TIMEOUT_MS,
  })

  const dshHome = envPath(env, 'DSH_HOME') ?? path.join(homedir, '.dsh')
  const dataDir = assertDedicatedDataDir(
    configuredPath(
      rawConfig.dataDir ?? envPath(env, 'MATLAB_LAZY_DATA_DIR'),
      'dataDir',
      packageDir,
      homedir,
    ) ?? path.resolve(dshHome, 'matlab-lazy-mcp'),
    packageDir,
    homedir,
    env,
  )

  const mcpLogsDir = path.join(dataDir, 'mcp-error-logs')
  assertLogFolderLength(mcpLogsDir)

  const workspace = configuredPath(
    rawConfig.workspace ?? envPath(env, 'MATLAB_LAZY_WORKSPACE'),
    'workspace',
    packageDir,
    homedir,
  ) ?? path.resolve(homedir)

  const bundledArtifactsDir = path.join(packageDir, 'vendor', 'matlab-agentic-toolkits', 'v1')
  const artifactsDir = configuredPath(
    rawConfig.artifactsDir ?? envPath(env, 'MATLAB_LAZY_ARTIFACTS_DIR'),
    'artifactsDir',
    packageDir,
    homedir,
  ) ?? firstDirectory([bundledArtifactsDir])
  if (!artifactsDir) {
    throw new Error(
      'matlab-lazy-mcp: bundled MathWorks runtime artifacts were not found; '
      + 'reinstall the plugin or set config.artifactsDir to an artifacts directory',
    )
  }

  const serverExe = firstFile([
    configuredPath(envPath(env, 'MATLAB_LAZY_SERVER_EXE'), 'MATLAB_LAZY_SERVER_EXE', packageDir, homedir),
    path.join(artifactsDir, 'bin', 'matlab-mcp-server.exe'),
  ])
  if (!serverExe) {
    throw new Error(`matlab-lazy-mcp: official MCP server not found under ${artifactsDir}`)
  }

  const extensionFiles = [
    path.join(artifactsDir, 'toolkits', 'matlab-agentic-toolkit', 'tools-catalog', 'matlab-core', 'tools.json'),
    path.join(artifactsDir, 'toolkits', 'simulink-agentic-toolkit', 'tools', 'tools.json'),
  ]
  for (const extensionFile of extensionFiles) {
    if (!isFile(extensionFile)) {
      throw new Error(`matlab-lazy-mcp: toolkit extension file is missing: ${extensionFile}`)
    }
  }

  const configuredMatlab = configuredPath(rawConfig.matlabExe, 'matlabExe', packageDir, homedir)
  const envMatlabMcp = configuredPath(envPath(env, 'MATLAB_MCP_MATLAB_EXE'), 'MATLAB_MCP_MATLAB_EXE', packageDir, homedir)
  const envMatlabLazy = configuredPath(envPath(env, 'MATLAB_LAZY_MATLAB_EXE'), 'MATLAB_LAZY_MATLAB_EXE', packageDir, homedir)
  const matlabRoot = envPath(env, 'MATLAB_ROOT')
  const matlabRootExe = matlabRoot ? path.join(matlabRoot, 'bin', 'matlab.exe') : undefined
  const matlabOnPath = findOnPath('matlab.exe', env)
  const matlabInProgramFiles = discoverMatlabInProgramFiles(env)

  // MATLAB is a deferred dependency: missing MATLAB still allows plugin & skill
  // registration and returns an actionable error on the first MATLAB tool call.
  let matlabExe: string | undefined
  let matlabExeSource: MatlabExeSource = 'missing'
  let configuredMatlabExeNotFound: string | undefined

  if (configuredMatlab && isFile(configuredMatlab)) {
    matlabExe = path.normalize(configuredMatlab)
    matlabExeSource = 'config'
  } else {
    if (configuredMatlab) {
      configuredMatlabExeNotFound = configuredMatlab
    }
    const envMatch = firstFile([envMatlabMcp, envMatlabLazy])
    if (envMatch) {
      matlabExe = envMatch
      matlabExeSource = 'env'
    } else if (matlabRootExe && isFile(matlabRootExe)) {
      matlabExe = path.normalize(matlabRootExe)
      matlabExeSource = 'matlab-root'
    } else if (matlabOnPath) {
      matlabExe = path.normalize(matlabOnPath)
      matlabExeSource = 'path'
    } else if (matlabInProgramFiles) {
      matlabExe = matlabInProgramFiles
      matlabExeSource = 'program-files'
    }
  }
  const matlabExeMissing = matlabExe === undefined

  const stateDir = path.join(dataDir, 'state')
  const tmpDir = path.join(dataDir, 'tmp')
  const bootDir = path.join(dataDir, 'boot')
  const pipeName = computePipeName(dataDir)

  const args = [
    bridgeScript,
    '--matlab-session-mode=existing',
    '--initialize-matlab-on-startup=false',
    ...extensionFiles.map(file => `--extension-file=${file}`),
    '--disable-telemetry=true',
    `--log-folder=${mcpLogsDir}`,
    '--log-level=error',
  ]

  const electronRunAsNode = envPath(env, 'ELECTRON_RUN_AS_NODE')
  const childEnv: Record<string, string> = {
    TEMP: tmpDir,
    TMP: tmpDir,
    WINDIR: envPath(env, 'WINDIR') ?? envPath(env, 'windir') ?? envPath(env, 'SystemRoot') ?? 'C:\\Windows',
    ...(electronRunAsNode ? { ELECTRON_RUN_AS_NODE: electronRunAsNode } : {}),
    MATLAB_LAZY_DATA_DIR: dataDir,
    MATLAB_LAZY_ARTIFACTS_DIR: artifactsDir,
    MATLAB_LAZY_SERVER_EXE: serverExe,
    MATLAB_LAZY_WORKSPACE: workspace,
    MATLAB_LAZY_BOOT_SCRIPT: bootScript,
    MATLAB_LAZY_DAEMON_SCRIPT: daemonScript,
    MATLAB_LAZY_PIPE_NAME: pipeName,
    ...(matlabExe ? { MATLAB_MCP_MATLAB_EXE: matlabExe } : {}),
    MATLAB_MCP_IDLE_TIMEOUT_SECONDS: String(idleTimeoutSeconds),
    MATLAB_LAZY_TMP_MAX_MIB: String(tmpMaxSizeMiB),
  }

  return {
    serverName,
    idleTimeoutSeconds,
    tmpMaxSizeMiB,
    toolCallTimeoutMs,
    startupTimeoutMs,
    pluginDir: packageDir,
    bridgeScript,
    daemonScript,
    bootScript,
    skillsDir,
    artifactsDir,
    serverExe,
    nodePath,
    matlabExe,
    matlabExeSource,
    matlabExeMissing,
    ...(configuredMatlabExeNotFound !== undefined ? { configuredMatlabExeNotFound } : {}),
    workspace,
    dataDir,
    pipeName,
    mcpLogsDir,
    stateDir,
    tmpDir,
    bootDir,
    extensionFiles,
    directories: [dataDir, stateDir, tmpDir, bootDir, workspace],
    entry: {
      transport: 'stdio',
      command: nodePath,
      args,
      env: childEnv,
      cwd: workspace,
      toolCallTimeoutMs,
      startupTimeoutMs,
    },
  }
}

/** Create the isolated mutable directories needed by the daemon and MATLAB. */
export function prepareRuntime(runtime: ResolvedRuntime): ResolvedRuntime {
  for (const directory of runtime.directories) {
    mkdirSync(directory, { recursive: true })
  }
  return runtime
}
