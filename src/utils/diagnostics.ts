import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

export type DiagnosticErrorCode =
  | 'matlab-missing'
  | 'matlab-addon-missing'
  | 'matlab-license-error'
  | 'matlab-boot-failed'
  | 'matlab-timeout'
  | 'session-start-failed'
  | 'official-server-log-dir-unwritable'
  | 'official-server-af-unix-limit'
  | 'official-server-spawn-failed'
  | 'official-server-init-timeout'
  | 'official-server-exited'
  | 'bridge-connect-failed'
  | 'daemon-dispatch-failed'

export interface AgentDiagnosticReport {
  code: DiagnosticErrorCode
  summary: string
  cause?: string
  context: Record<string, string | number | boolean | null>
  hints: string[]
}

const MAX_CAUSE_CHARS = 1_024

function truncateCause(raw: string): string {
  const cleaned = raw.replace(/\r\n/g, '\n').trim()
  if (cleaned.length <= MAX_CAUSE_CHARS) {
    return cleaned
  }
  return `...${cleaned.slice(cleaned.length - MAX_CAUSE_CHARS)}`
}

/**
 * Format a self-contained, copy-paste-ready diagnostic block that users can
 * hand directly to an AI agent to diagnose and fix the failure.
 */
export function formatAgentDiagnosticMessage(report: AgentDiagnosticReport): string {
  const lines: string[] = [
    `[dsh-matlab-lazy-mcp] ${report.summary}`,
    `Code: ${report.code}`,
  ]

  const cause = report.cause ? truncateCause(report.cause) : ''
  if (cause) {
    lines.push(`Cause: ${cause}`)
  }

  const contextEntries = Object.entries(report.context).filter(
    ([, value]) => value !== undefined && value !== '',
  )
  if (contextEntries.length > 0) {
    lines.push('Context:')
    for (const [key, value] of contextEntries) {
      lines.push(`  - ${key}: ${value === null ? 'null' : String(value)}`)
    }
  }

  if (report.hints.length > 0) {
    lines.push('Fix hints:')
    report.hints.forEach((hint, index) => {
      lines.push(`  ${index + 1}. ${hint}`)
    })
  }

  return lines.join('\n')
}

/**
 * Read the tail of the most recently modified `.log` or `.txt` file directly
 * inside `mcpLogsDir` (non-recursive, ignores sockets/subdirectories).
 */
export function readRecentErrorLogTail(mcpLogsDir: string, maxChars = 1_024): string | null {
  try {
    const entries = readdirSync(mcpLogsDir, { withFileTypes: true })
    const candidates: Array<{ file: string; mtimeMs: number }> = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (!/\.(log|txt)$/i.test(entry.name)) continue
      const fullPath = path.join(mcpLogsDir, entry.name)
      try {
        const info = statSync(fullPath)
        if (info.isFile() && info.size > 0) {
          candidates.push({ file: fullPath, mtimeMs: info.mtimeMs })
        }
      } catch {
        continue
      }
    }
    if (candidates.length === 0) return null
    candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
    const content = readFileSync(candidates[0]!.file, 'utf8')
    const lines = content
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
    if (lines.length === 0) return null
    const joined = lines.slice(-8).join(' | ')
    return joined.length > maxChars ? `...${joined.slice(joined.length - maxChars)}` : joined
  } catch {
    return null
  }
}

export interface OfficialServerFailureInput {
  code: number | null
  signal: NodeJS.Signals | null
  expectedStop?: boolean
  stderrTail?: string | null
  logTail?: string | null
  errorMessage?: string
  mcpLogsDir: string
  dataDir: string
  serverExe: string
  matlabExe?: string
  pipeName?: string
}

export function classifyOfficialServerFailure(
  input: OfficialServerFailureInput,
): AgentDiagnosticReport {
  const stderr = input.stderrTail?.trim() ?? ''
  const logTail = input.logTail?.trim() ?? ''
  const errMsg = input.errorMessage?.trim() ?? ''
  const combined = [stderr, logTail, errMsg].filter(Boolean).join('\n')
  const cause = stderr || logTail || errMsg || undefined
  const mcpLogsBytes = Buffer.byteLength(input.mcpLogsDir, 'utf8')

  const context: Record<string, string | number | boolean | null> = {
    exitCode: input.code,
    signal: input.signal,
    dataDir: input.dataDir,
    mcpLogsDir: input.mcpLogsDir,
    mcpLogsBytes,
    serverExe: input.serverExe,
    matlabExe: input.matlabExe ?? null,
    ...(input.pipeName ? { pipeName: input.pipeName } : {}),
    statusFile: path.join(input.dataDir, 'plugin-status.json'),
    ...(logTail ? { logTail } : {}),
  }

  if (input.expectedStop) {
    return {
      code: 'official-server-exited',
      summary: 'Official MATLAB MCP server stopped while idle.',
      ...(cause ? { cause } : {}),
      context,
      hints: ['Retry the request to restart the official MATLAB MCP server automatically.'],
    }
  }

  if (/Failed to create (file|directory)|Access is denied|permission denied|EPERM|EACCES/i.test(combined)) {
    return {
      code: 'official-server-log-dir-unwritable',
      summary: 'Official MATLAB MCP server cannot write to its log directory.',
      ...(cause ? { cause } : {}),
      context,
      hints: [
        `Check folder write permissions and Windows security rules (Controlled Folder Access, antivirus, or sandbox restrictions) for: ${input.mcpLogsDir}`,
        'Set config.dataDir (or MATLAB_LAZY_DATA_DIR) to a dedicated, writable directory whose <dataDir>\\mcp-error-logs path stays within 80 UTF-8 bytes (for example C:\\dsh-matlab-data or %DSH_HOME%\\matlab-lazy-mcp).',
      ],
    }
  }

  if (/AF_UNIX|watchdog|socket|sun_path|path.*too long/i.test(combined)) {
    return {
      code: 'official-server-af-unix-limit',
      summary: 'Official MATLAB MCP server failed to bind its watchdog socket due to path length.',
      ...(cause ? { cause } : {}),
      context,
      hints: [
        `The current mcpLogsDir is ${mcpLogsBytes} UTF-8 bytes (limit is 80 bytes on Windows AF_UNIX sockets).`,
        'Shorten config.dataDir (or MATLAB_LAZY_DATA_DIR) so <dataDir>\\mcp-error-logs stays within 80 UTF-8 bytes (for example C:\\dsh-matlab-data).',
      ],
    }
  }

  if (/ENOENT|not found|cannot find|spawn/i.test(combined)) {
    return {
      code: 'official-server-spawn-failed',
      summary: 'Official MATLAB MCP server executable could not be started.',
      ...(cause ? { cause } : {}),
      context,
      hints: [
        `Verify that the bundled executable exists and is not quarantined by antivirus: ${input.serverExe}`,
        'Reinstall dsh-matlab-lazy-mcp or check config.artifactsDir / MATLAB_LAZY_SERVER_EXE.',
      ],
    }
  }

  if (/Timed out waiting for official MATLAB MCP server synthetic initialize/i.test(combined)) {
    return {
      code: 'official-server-init-timeout',
      summary: 'Official MATLAB MCP server timed out during initialization.',
      ...(cause ? { cause } : {}),
      context,
      hints: [
        'Increase config.startupTimeoutMs if the machine is under heavy load.',
        `Check whether "${input.serverExe}" starts cleanly without being blocked by security software.`,
      ],
    }
  }

  return {
    code: 'official-server-exited',
    summary: `Official MATLAB MCP server exited unexpectedly (code=${input.code}, signal=${input.signal}).`,
    ...(cause ? { cause } : {}),
    context,
    hints: [
      'Inspect the Cause field above and daemonDiagnostics in plugin-status.json for details.',
      'Verify config.dataDir is writable and short (<= 80 UTF-8 bytes including \\mcp-error-logs), then retry.',
    ],
  }
}

export interface MatlabFailureInput {
  baseReason: 'matlab-missing' | 'session-start-failed'
  rawMessage: string
  bootStatus?: string | null
  matlabExe?: string
  bootScript?: string
  workspace?: string
  dataDir?: string
  sessionFile?: string
  sessionWaitMs?: number
}

export function classifyMatlabFailure(input: MatlabFailureInput): AgentDiagnosticReport {
  const bootStatus = input.bootStatus?.trim() ?? ''
  const combined = [input.rawMessage, bootStatus].filter(Boolean).join('\n')
  const cause = bootStatus && !input.rawMessage.includes(bootStatus)
    ? `${input.rawMessage} | bootStatus: ${bootStatus}`
    : input.rawMessage

  const context: Record<string, string | number | boolean | null> = {
    matlabExe: input.matlabExe ?? null,
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.dataDir ? { dataDir: input.dataDir } : {}),
    ...(input.bootScript ? { bootScript: input.bootScript } : {}),
    ...(input.sessionFile ? { sessionFile: input.sessionFile } : {}),
    ...(input.sessionWaitMs !== undefined ? { sessionWaitMs: input.sessionWaitMs } : {}),
    ...(bootStatus ? { bootStatus } : {}),
  }

  if (input.baseReason === 'matlab-missing') {
    return {
      code: 'matlab-missing',
      summary: 'matlab.exe was not found on this machine.',
      cause: input.rawMessage,
      context,
      hints: [
        'Set config.matlabExe to the full path of matlab.exe (for example C:\\Program Files\\MATLAB\\R2025a\\bin\\matlab.exe).',
        'Or set MATLAB_MCP_MATLAB_EXE / MATLAB_ROOT, or add MATLAB\\bin to PATH, then retry the tool call.',
      ],
    }
  }

  if (/MissingAddons|shareMATLABSession|MATLABMCPServerToolbox/i.test(combined)) {
    return {
      code: 'matlab-addon-missing',
      summary: 'Required MathWorks MATLAB Add-Ons are missing or not registered.',
      cause,
      context,
      hints: [
        'Install all three required Add-Ons in MATLAB: MATLAB MCP Server Toolbox, MATLAB Agentic Toolkit (MATLAB Core Tools), and Simulink Agentic Toolkit.',
        'Verify they exist under %APPDATA%\\MathWorks\\MATLAB Add-Ons and retry.',
      ],
    }
  }

  if (/License Manager Error|license checkout|licensing/i.test(combined)) {
    return {
      code: 'matlab-license-error',
      summary: 'MATLAB failed to check out a valid license during headless startup.',
      cause,
      context,
      hints: [
        'Run "matlab -nodesktop" in a terminal to confirm MATLAB activates and starts without licensing prompts.',
        'Once licensing succeeds interactively, retry the tool call.',
      ],
    }
  }

  if (/timed out waiting for shared MATLAB session/i.test(combined)) {
    return {
      code: 'matlab-timeout',
      summary: 'Timed out waiting for the shared MATLAB session to become ready.',
      cause,
      context,
      hints: [
        'Inspect bootStatus in Context above to see the last step reached by matlab_mcp_shared_boot.m.',
        'Confirm MATLAB is R2023a+ and can run shareMATLABSession() without modal dialogs.',
        'Increase config.startupTimeoutMs (or MATLAB_LAZY_SESSION_WAIT_MS) if cold boot takes longer on this machine.',
      ],
    }
  }

  return {
    code: 'matlab-boot-failed',
    summary: 'Failed to start the shared MATLAB session.',
    cause,
    context,
    hints: [
      'Inspect bootStatus and Cause above for the exact MATLAB error message.',
      'Confirm MATLAB R2023a+ starts cleanly with "-nodesktop -noDisplayDesktop" and that MATLAB MCP Server Toolbox is installed.',
    ],
  }
}

export interface BridgeConnectFailureInput {
  pipeName: string
  daemonScript: string
  dataDir: string
  nodePath: string
  error: unknown
}

export function buildBridgeConnectFailureMessage(input: BridgeConnectFailureInput): string {
  const errMsg = input.error instanceof Error ? input.error.message : String(input.error)
  return formatAgentDiagnosticMessage({
    code: 'bridge-connect-failed',
    summary: 'stdio bridge failed to connect to the Named Pipe daemon.',
    cause: errMsg,
    context: {
      pipeName: input.pipeName,
      daemonScript: input.daemonScript,
      dataDir: input.dataDir,
      nodePath: input.nodePath,
      statusFile: path.join(input.dataDir, 'plugin-status.json'),
    },
    hints: [
      'If running from a local source checkout, run "npm run build" to make sure dist/daemon/main.js exists and is up to date.',
      `Inspect daemonDiagnostics in ${path.join(input.dataDir, 'plugin-status.json')} for any daemon startup error.`,
      'Check whether antivirus or sandbox policies block Windows Named Pipes or detached Node.js background processes.',
    ],
  })
}
