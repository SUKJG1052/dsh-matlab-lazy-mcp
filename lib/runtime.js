import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

/**
 * Directories the plugin deletes from (`tmp/`, `logs/`, `mcp-error-logs/`) must
 * never be a shared location: pointing `dataDir` at a drive root or the user's
 * home would let the launcher clean files it does not own.
 */
function assertDedicatedDataDir(dataDir, homedir, env) {
  const resolved = path.resolve(dataDir)
  const forbidden = new Map([
    ['a drive or share root', path.parse(resolved).root],
    ['the user home directory', path.resolve(homedir)],
    ['the Windows directory', envPath(env, 'WINDIR') ?? envPath(env, 'SystemRoot')],
    ['the DSH home directory', envPath(env, 'DSH_HOME')],
  ])
  for (const [label, candidate] of forbidden) {
    if (candidate && path.resolve(candidate).toLowerCase() === resolved.toLowerCase()) {
      throw new Error(
        `matlab-lazy-mcp: dataDir must be a dedicated directory, not ${label}: ${resolved}. `
        + 'Choose a new or empty directory such as %DSH_HOME%\\matlab-lazy-mcp.',
      )
    }
  }
  return resolved
}

export const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  serverName: 'matlab',
  idleTimeoutSeconds: 300,
  tmpMaxSizeMiB: 128,
  toolCallTimeoutMs: 600_000,
  startupTimeoutMs: 180_000,
})

function isFile(candidate) {
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

function isDirectory(candidate) {
  try {
    return statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

function firstFile(candidates) {
  for (const candidate of candidates) {
    if (candidate && isFile(candidate)) return path.normalize(candidate)
  }
  return undefined
}

function firstDirectory(candidates) {
  for (const candidate of candidates) {
    if (candidate && isDirectory(candidate)) return path.normalize(candidate)
  }
  return undefined
}

function configuredPath(value, label, pluginDir) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new TypeError(`matlab-lazy-mcp: ${label} must be a path string`)
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const expanded = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')
    ? path.join(os.homedir(), trimmed.slice(1))
    : trimmed
  return path.resolve(path.isAbsolute(expanded) ? expanded : path.join(pluginDir, expanded))
}

function envPath(env, name) {
  const value = env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function pathsFromEnv(env, name) {
  const raw = env[name] ?? (name === 'PATH' ? env.Path : undefined) ?? ''
  return raw.split(path.delimiter).map(entry => entry.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
}

function findOnPath(executable, env) {
  for (const directory of pathsFromEnv(env, 'PATH')) {
    const candidate = path.join(directory, executable)
    if (isFile(candidate)) return candidate
  }
  return undefined
}

// Windows ships `python.exe` / `python3.exe` App Execution Aliases under this
// directory. They are 0-byte reparse points, so `isFile()` accepts them, but
// starting one opens the Store instead of running Python. Never select them.
const WINDOWS_APPS_ALIAS = /windowsapps/i
const PY_LAUNCHER_TIMEOUT_MS = 10_000

/** True only for a real, non-empty Python executable outside the Store aliases. */
function isUsablePython(candidate) {
  if (!candidate || WINDOWS_APPS_ALIAS.test(candidate)) return false
  try {
    const stats = statSync(candidate)
    return stats.isFile() && stats.size > 0
  } catch {
    return false
  }
}

function findUsablePythonOnPath(executable, env) {
  for (const directory of pathsFromEnv(env, 'PATH')) {
    const candidate = path.join(directory, executable)
    if (isUsablePython(candidate)) return path.normalize(candidate)
  }
  return undefined
}

/**
 * Ask the Python launcher which interpreter `-3` resolves to.
 *
 * Only the launcher is started here; the reported interpreter is trusted as a
 * path and verified as a real file. The candidate is never executed to prove
 * that it works.
 */
function pythonFromLauncher(env) {
  try {
    const result = spawnSync('py', ['-3', '-c', 'import sys;print(sys.executable)'], {
      encoding: 'utf8',
      timeout: PY_LAUNCHER_TIMEOUT_MS,
      windowsHide: true,
      env,
    })
    if (result.error || result.status !== 0) return undefined
    const reported = (result.stdout ?? '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .pop()
    return reported && isUsablePython(reported) ? path.normalize(reported) : undefined
  } catch {
    return undefined
  }
}

/**
 * Compact installer directory names to comparable version parts:
 * `Python314` → `[3, 14]`, `Python39` → `[3, 9]`, `Python3.14.1` → `[3, 14, 1]`.
 */
function pythonVersionParts(directoryName) {
  const groups = directoryName.replace(/^python/i, '').match(/\d+/g)
  if (!groups) return []
  if (groups.length === 1 && groups[0].length >= 2) {
    return [Number(groups[0][0]), Number(groups[0].slice(1))]
  }
  return groups.map(Number)
}

function pythonFromLocalAppData(env, homedir) {
  const localAppData = envPath(env, 'LOCALAPPDATA') ?? path.join(homedir, 'AppData', 'Local')
  const pythonRoot = path.join(localAppData, 'Programs', 'Python')
  let entries
  try {
    entries = readdirSync(pythonRoot, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter(entry => entry.isDirectory() && /^Python3/i.test(entry.name))
    .map(entry => ({ name: entry.name, version: pythonVersionParts(entry.name) }))
    .sort((left, right) => {
      for (let index = 0; index < Math.max(left.version.length, right.version.length); index += 1) {
        const difference = (right.version[index] ?? -1) - (left.version[index] ?? -1)
        if (difference !== 0) return difference
      }
      return left.name.localeCompare(right.name)
    })
    .map(entry => path.join(pythonRoot, entry.name, 'python.exe'))
    .filter(isUsablePython)
    .map(candidate => path.normalize(candidate))
}

/**
 * Read a numeric config key without silent coercion.
 *
 * The exported `Config` schema owns type validation for plugin config, so a
 * string (including the empty string, which schemastery rejects for
 * `Schema.number()`) or a boolean reaching this function is a programming
 * error and must fail loudly instead of being converted with `Number()`.
 * Only an absent value (`undefined`/`null`) falls back to
 * `DEFAULT_RUNTIME_CONFIG`; range/positivity checks stay here.
 */
function numberSetting(config, label, { integer = false, positive = false } = {}) {
  const value = config[label]
  if (value === undefined || value === null) return DEFAULT_RUNTIME_CONFIG[label]
  const expectation = `${positive ? 'positive' : 'non-negative'} ${integer ? 'integer' : 'number'}`
  if (typeof value !== 'number') {
    throw new TypeError(`matlab-lazy-mcp: ${label} must be a ${expectation} (got ${typeof value})`)
  }
  if (!Number.isFinite(value) || (positive ? value <= 0 : value < 0) || (integer && !Number.isInteger(value))) {
    throw new RangeError(`matlab-lazy-mcp: ${label} must be a ${expectation}`)
  }
  return value
}

/**
 * Resolve the paths and the stdio server entry used by the plugin.
 *
 * Runtime artifacts, launcher files, and skills all live inside the installed
 * package. Mutable data defaults to the user's DSH home, and the default
 * workspace is the user's home directory; both can be overridden in config.
 * No MATLAB session or MCP server process is started by this function; the
 * only child process it may run is the short-lived `py -3` probe used to
 * locate a Python interpreter.
 */
export function resolveRuntime({ config = {}, pluginDir, env = process.env, homedir = os.homedir() }) {
  if (process.platform !== 'win32') {
    throw new Error('matlab-lazy-mcp: this initial release supports Windows only')
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('matlab-lazy-mcp: config must be an object')
  }

  const packageDir = path.resolve(pluginDir)
  const launcherScript = path.join(packageDir, 'launcher', 'matlab_mcp_launcher.py')
  const bootScript = path.join(packageDir, 'launcher', 'matlab_mcp_shared_boot.m')
  const skillsDir = path.join(packageDir, 'skills')
  for (const [label, target] of [
    ['launcher', launcherScript],
    ['MATLAB boot script', bootScript],
    ['skills directory', skillsDir],
  ]) {
    if (!existsSync(target)) throw new Error(`matlab-lazy-mcp: packaged ${label} is missing: ${target}`)
  }

  const rawServerName = config.serverName ?? DEFAULT_RUNTIME_CONFIG.serverName
  if (typeof rawServerName !== 'string') {
    throw new TypeError('matlab-lazy-mcp: serverName must be a string')
  }
  const serverName = rawServerName.trim()
  if (!SERVER_NAME.test(serverName)) {
    throw new Error('matlab-lazy-mcp: serverName must match [A-Za-z0-9_-]{1,32}')
  }
  const idleTimeoutSeconds = numberSetting(config, 'idleTimeoutSeconds')
  const tmpMaxSizeMiB = numberSetting(config, 'tmpMaxSizeMiB')
  const toolCallTimeoutMs = numberSetting(config, 'toolCallTimeoutMs', { integer: true, positive: true })
  const startupTimeoutMs = numberSetting(config, 'startupTimeoutMs', { integer: true, positive: true })

  const dshHome = envPath(env, 'DSH_HOME') ?? path.join(homedir, '.dsh')
  const dataDir = assertDedicatedDataDir(configuredPath(
    config.dataDir ?? envPath(env, 'MATLAB_LAZY_DATA_DIR'),
    'dataDir',
    packageDir,
  ) ?? path.resolve(dshHome, 'matlab-lazy-mcp'), homedir, env)
  const workspace = configuredPath(
    config.workspace ?? envPath(env, 'MATLAB_LAZY_WORKSPACE'),
    'workspace',
    packageDir,
  ) ?? path.resolve(homedir)

  const bundledArtifactsDir = path.join(packageDir, 'vendor', 'matlab-agentic-toolkits', 'v1')
  const artifactsDir = configuredPath(
    config.artifactsDir ?? envPath(env, 'MATLAB_LAZY_ARTIFACTS_DIR'),
    'artifactsDir',
    packageDir,
  ) ?? firstDirectory([bundledArtifactsDir])
  if (!artifactsDir) {
    throw new Error(
      'matlab-lazy-mcp: bundled MathWorks runtime artifacts were not found; '
      + 'reinstall the plugin or set config.artifactsDir to an artifacts directory',
    )
  }

  const serverExe = firstFile([
    configuredPath(envPath(env, 'MATLAB_LAZY_SERVER_EXE'), 'MATLAB_LAZY_SERVER_EXE', packageDir),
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

  const configuredPython = configuredPath(
    config.pythonPath ?? envPath(env, 'MATLAB_LAZY_PYTHON'),
    'pythonPath',
    packageDir,
  )
  // The chain is lazy so a configured interpreter short-circuits everything
  // below it: no `py` probe and no directory scans when a valid path is set.
  const pythonSources = [
    {
      source: 'config.pythonPath / env MATLAB_LAZY_PYTHON',
      candidates: () => [configuredPython],
    },
    {
      source: 'py -3 launcher',
      candidates: () => [pythonFromLauncher(env)],
    },
    {
      source: 'LOCALAPPDATA Programs\\Python\\Python3*',
      candidates: () => pythonFromLocalAppData(env, homedir),
    },
    {
      source: 'PATH python3.exe',
      candidates: () => [findUsablePythonOnPath('python3.exe', env)],
    },
    {
      source: 'PATH python.exe',
      candidates: () => [findUsablePythonOnPath('python.exe', env)],
    },
  ]
  const attemptedPython = []
  let pythonPath
  for (const pythonSource of pythonSources) {
    const candidates = pythonSource.candidates()
    for (const candidate of candidates) {
      if (isUsablePython(candidate)) {
        pythonPath = path.normalize(candidate)
        break
      }
      attemptedPython.push({ source: pythonSource.source, candidate })
    }
    if (pythonPath) break
    if (!attemptedPython.some(entry => entry.source === pythonSource.source)) {
      attemptedPython.push({ source: pythonSource.source, candidate: undefined })
    }
  }
  if (!pythonPath) {
    const tried = []
    const seen = new Set()
    for (const entry of attemptedPython) {
      const key = entry.candidate ?? `missing:${entry.source}`
      if (seen.has(key)) continue
      seen.add(key)
      tried.push(`${entry.source}: ${entry.candidate ?? 'not found'}`)
    }
    throw new Error(
      'matlab-lazy-mcp: Python was not found. Tried in order: '
      + `${tried.join('; ')}. Set config.pythonPath to your python.exe `
      + '(for example C:\\Users\\<you>\\AppData\\Local\\Programs\\Python\\Python314\\python.exe), '
      + 'or add python.exe to PATH. Python aliases under WindowsApps are ignored because '
      + 'they open the Microsoft Store instead of running Python.',
    )
  }

  const matlabRoot = envPath(env, 'MATLAB_ROOT')
  const matlabOnPath = findOnPath('matlab.exe', env)
  // MATLAB is a deferred dependency: a missing installation must not stop the
  // plugin from registering its MCP server and skills. The launcher turns the
  // absence into an actionable error on the first tool call instead.
  const matlabExe = firstFile([
    configuredPath(config.matlabExe, 'matlabExe', packageDir),
    configuredPath(envPath(env, 'MATLAB_MCP_MATLAB_EXE'), 'MATLAB_MCP_MATLAB_EXE', packageDir),
    configuredPath(envPath(env, 'MATLAB_LAZY_MATLAB_EXE'), 'MATLAB_LAZY_MATLAB_EXE', packageDir),
    matlabRoot ? path.join(matlabRoot, 'bin', 'matlab.exe') : undefined,
    matlabOnPath,
  ])
  const matlabExeMissing = matlabExe === undefined

  // The official server cannot disable its file logger. It only writes
  // error-level logs into this short-lived directory; the launcher sweeps it
  // before starting the server and after the server exits.
  const mcpLogsDir = path.join(dataDir, 'mcp-error-logs')
  const stateDir = path.join(dataDir, 'state')
  const tmpDir = path.join(dataDir, 'tmp')

  const args = [
    '-u',
    launcherScript,
    '--matlab-session-mode=existing',
    '--initialize-matlab-on-startup=false',
    ...extensionFiles.map(file => `--extension-file=${file}`),
    '--disable-telemetry=true',
    `--log-folder=${mcpLogsDir}`,
    '--log-level=error',
  ]
  const childEnv = {
    TEMP: tmpDir,
    TMP: tmpDir,
    WINDIR: envPath(env, 'WINDIR') ?? envPath(env, 'windir') ?? envPath(env, 'SystemRoot') ?? 'C:\\Windows',
    MATLAB_LAZY_DATA_DIR: dataDir,
    MATLAB_LAZY_ARTIFACTS_DIR: artifactsDir,
    MATLAB_LAZY_SERVER_EXE: serverExe,
    MATLAB_LAZY_WORKSPACE: workspace,
    // Only advertise a MATLAB path that exists. A missing MATLAB stays absent
    // from the child environment so the launcher reports its own first-call
    // error instead of inheriting a stale or empty path.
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
    launcherScript,
    bootScript,
    skillsDir,
    artifactsDir,
    serverExe,
    pythonPath,
    matlabExe,
    matlabExeMissing,
    workspace,
    dataDir,
    mcpLogsDir,
    stateDir,
    tmpDir,
    extensionFiles,
    directories: [dataDir, stateDir, tmpDir, workspace],
    entry: {
      transport: 'stdio',
      command: pythonPath,
      args,
      env: childEnv,
      cwd: workspace,
      toolCallTimeoutMs,
      startupTimeoutMs,
    },
  }
}

/** Create the directories the launcher and official server need. */
export function prepareRuntime(runtime) {
  for (const directory of runtime.directories) mkdirSync(directory, { recursive: true })
  return runtime
}
