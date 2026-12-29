# DSH-MATLAB-Lazy-MCP

面向 Windows 的纯 TypeScript / Node.js DSH 插件（**零 Python 依赖**）：把 MathWorks 官方 MATLAB MCP Server 的运行文件、工具扩展清单和 18 个官方技能打包进一个 DSH 插件。MATLAB 不会随 DSH 启动：只有第一个真正需要 MATLAB 的 MCP 请求到来时才无窗口地冷启动一个共享 MATLAB 会话；空闲 120 秒后自动回收，下次调用再按需冷启动。

> 本 README 中的行为均以当前 `v1.0.0` 仓库源码为依据。插件包名仍是 `dsh-matlab-lazy-mcp`，`cordis.patch.yml` 的行 id 不变；显示名与文档统一使用 **DSH-MATLAB-Lazy-MCP**。

## 功能

- **零 Python 依赖**：v2 以纯 TypeScript / Node.js 重构，直接复用 DSH 宿主的 Node.js 运行时（`process.execPath`），不再要求本机安装 Python 3 或排查 `WindowsApps` 商店别名。
- **一个 MCP 服务器**：通过 DSH 的 `mcpManager` 注册名为 `matlab`（可配置）的 stdio 服务器，工具名形如 `mcp__matlab__*`。
  - 官方 server 内置 5 个核心工具：`detect_matlab_toolboxes`、`check_matlab_code`、`evaluate_matlab_code`、`run_matlab_file`、`run_matlab_test_file`。
  - 随包附带两份扩展清单：MATLAB 桌面控制 2 个工具（`read_matlab_desktop`、`control_matlab_desktop`，需要 R2025a+ 的 MATLAB 桌面）与 Simulink 9 个工具（`model_overview`、`model_read`、`model_edit` 等），共 16 个工具。
- **18 个官方技能**：`matlab-core` 6 个 + `model-based-design-core` 12 个（Simulink/Stateflow 建模、仿真、需求、审查、文档等），在插件加载时注册为 DSH runtime skills，不再依赖 `~/.dsh/skills` 里的手工副本。
- **薄 stdio bridge + Named Pipe 单例守护进程**：
  - 每个 DSH 会话仅拉起一个极简的 `dist/bridge/stdio-bridge.js`（负责 stdin/stdout 与命名管道字节透传，无额外状态）。
  - 同一 `dataDir` 对应唯一的 Windows Named Pipe 单例守护进程 `\\.\pipe\dsh-matlab-lazy-<hash>`（`dist/daemon/main.js`），集中管理 MCP 发现缓存、官方 `matlab-mcp-server.exe` 以及共享 MATLAB 进程。
- **统一异步状态机与在途请求保护**：
  - Daemon 内置统一异步状态机（`IDLE -> STARTING -> RUNNING -> STOPPING`），具备 single-flight 并发启动去重——多个请求同时触发冷启动时共享同一次启动过程，不会重复拉起 MATLAB。
  - 精确追踪每个请求的在途状态（in-flight protection）：只要存在尚未返回响应的 MATLAB/Simulink 长耗时调用（即使超过 120 秒），空闲回收定时器绝不会中途杀死会话。
  - 内置 200 条有界内存诊断环形缓冲区（diagnostic ring buffer），便于排查状态流转与异常而不落盘无界日志。
- **OS 级瞬时断连回收**：基于 Windows Named Pipe 的连接关闭事件（`close`）实时感知 DSH 会话退出，彻底替代 v1 的 `.lease` 租约文件、2 秒轮询 watchdog、`msvcrt` 字节锁与 `tasklist.exe` 轮询；最后一个活跃客户端断开后即时触发回收流程。
- **无窗口运行**：后台守护进程、官方 MCP server 与共享 MATLAB 全程以隐藏窗口模式启动（`windowsHide: true` / `-nodesktop -noDisplayDesktop`），不弹出终端窗口。
- **空闲回收与临时数据清理**：默认 120 秒无 MATLAB 请求且无在途请求时停止 MATLAB；`tmp/` 超过 128 MiB 时，在 MATLAB 未运行或确认已退出后清理修改时间超过 6 小时的顶层条目。

## 环境要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows（`os: win32`，`dsh.bundle.platforms: ["win32"]`；使用 Windows Named Pipe `\\.\pipe\...` 与无窗口进程控制） |
| Node.js | 直接复用 DSH 宿主 Node.js 运行时（`process.execPath`）；开发构建与测试使用 Node 20+ |
| MATLAB | **R2023a 或更高版本**。插件固定使用 `--matlab-session-mode=existing`，该模式从 R2023a 起支持 |
| Simulink | Simulink 工具与 12 个 Simulink 技能需要 Simulink（官方要求 R2023a+）；MATLAB 技能本身不强制 |
| MATLAB Add-Ons | `MATLAB MCP Server Toolbox`、`MATLAB Agentic Toolkit`（MATLAB Core Tools）、`Simulink Agentic Toolkit` |
| DSH | `engines.dsh` 声明为 `^0.3.0-rc.4 \|\| ^0.4.0-alpha.1`，即 `>=0.3.0-rc.4 <0.4.0-0` 与 `>=0.4.0-alpha.1 <0.5.0-0` 两条相邻大版本线；0.5.0 起拒绝 |

常见 Add-On 目录名（boot 脚本按前缀匹配并选取最高版本，版本号不必一致）：

- `MATLABMCPServerToolbox@0.5.0`（提供 `shareMATLABSession`）
- `MATLABAgenticToolkit0x3AMATLABCoreTools@0.1.0`
- `Simulink_Agentic_Toolkit@1.0.38`

官方 MCP server 与扩展清单的版本信息见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

## 安装

插件发布在 GitHub：[SUKJG1052/dsh-matlab-lazy-mcp](https://github.com/SUKJG1052/dsh-matlab-lazy-mcp)，当前正式版本为 `v1.0.0`。

### 安装前确认

- 已按[环境要求](#环境要求)装好 MATLAB R2023a+、Simulink 与三个 Add-On。MATLAB 不必加入 PATH，插件会按[探测顺序](#探测顺序)自动查找，也可以在配置里写 `matlabExe`（例如 `C:\Program Files\MATLAB\R2025a\bin\matlab.exe`）。
- profile 里没有其他占用 `matlab` 的插件或配置；如有，先看本节末尾的「与旧插件冲突」。

### 从 GitHub 安装

1. 在 DSH 左侧栏打开 **插件**。
2. 点击页面右上角的 **+ 添加插件**（点按钮右侧箭头再选 **安装第三方插件** 会打开同一个对话框），在对话框的输入框中填入 GitHub 地址，下面两种填法任选其一：

   - 指定 Release 标签的仓库地址（推荐，版本固定）：

   ```text
   github:SUKJG1052/dsh-matlab-lazy-mcp#v1.0.0
   ```

   - 或者直接填 Release 附件的下载链接：

   ```text
   https://github.com/SUKJG1052/dsh-matlab-lazy-mcp/releases/download/v1.0.0/dsh-matlab-lazy-mcp-1.0.0.tgz
   ```

也可以用命令行安装（把 `YOUR_PROFILE` 换成你的 profile 名，例如 `desktop`）：

```powershell
dsh plugin --profile YOUR_PROFILE add github:SUKJG1052/dsh-matlab-lazy-mcp#v1.0.0
```

### 从本地源码目录安装（link）

开发或本地调试时，可以把 profile 直接指向这份源码目录：

```json
{
  "dependencies": {
    "dsh-matlab-lazy-mcp": "link:C:/Users/<you>/dsh-matlab-lazy-mcp"
  },
  "dsh": {
    "profile": {
      "bundles": ["...", "dsh-matlab-lazy-mcp"]
    }
  }
}
```

然后在 profile 目录执行 `dsh plugin --profile YOUR_PROFILE install`。

**两个必须注意的差异**（与 GitHub 分发的 `.tgz` 相比）：

1. **源码版需要先安装依赖并编译 TypeScript**。`package.json` 的入口指向 `./dist/index.js`，且 `dist/` 与 `node_modules/` 均在 `.gitignore` 中——**重新 clone 或修改 `src/` 后必须执行 `npm install` 和 `npm run build`**，否则 link 安装会因缺少编译产物或依赖而加载失败。
2. **patch 行的 `id` 与 `name` 必须与包名一致**。包名是 `dsh-matlab-lazy-mcp`（不是旧的自包含包名 `@local/dsh-matlab-lazy-mcp-standalone`）。若在 `cordis.patch.yml` 里用旧 `id` / `name` 覆盖配置，该 patch 会匹配不到行而被静默跳过，你改的 `workspace` / `dataDir` 就不会生效。

### 安装后检查

新开一个会话，确认：

- 工具列表中出现 16 个 `mcp__matlab__*` 工具；
- 技能列表中出现 18 个技能（如 `matlab-review-code`、`simulink-build-model`、`stateflow-apply-layout`）。

此时 MATLAB 还没有启动。第一次调用需要 MATLAB 的工具时，它才会无窗口地在后台启动；空闲 120 秒且无在途请求后自动退出。

### 与旧插件冲突

默认 `serverName: matlab`。如果 profile 里已有其他插件或配置注册了 `matlab`（例如旧的自包含包 `@local/dsh-matlab-lazy-mcp-standalone`，或手工添加的 `mcp-server-matlab` 行），DSH 会在加载时报冲突。先停用旧插件，或把本插件的 `serverName` 改成唯一名字（工具前缀随之变为 `mcp__<serverName>__*`）。

从 v1 升级到 v2 时，不再需要配置 `pythonPath`（v2 已移除该配置项与 Python 依赖）。

## 配置

插件通过 `dist/index.js` 导出 `Config`（schemastery schema），DSH 设置页可据此渲染表单，并在加载阶段完成前置校验。全部 **9 个键**：

| 键 | 默认值 | 说明与前置校验 |
|---|---|---|
| `serverName` | `matlab` | MCP 服务器名与工具命名空间；前置校验匹配正则 `^[A-Za-z0-9_-]{1,32}$`，且不能与其他已配置/已注册服务器重名 |
| `idleTimeoutSeconds` | `120` | 空闲回收秒数，非负数；`0` 禁用空闲回收 |
| `tmpMaxSizeMiB` | `128` | `tmp/` 清理阈值（MiB），非负数；`0` 禁用清理 |
| `toolCallTimeoutMs` | `600000` | 传给 DSH MCP 客户端的单次工具调用超时（毫秒）；前置校验为正整数且 `<= 2147483647` |
| `startupTimeoutMs` | `180000` | 传给 DSH MCP 客户端的启动超时（毫秒）；前置校验为正整数且 `<= 2147483647` |
| `matlabExe` | 自动探测 | `matlab.exe` 完整路径；缺失时插件仍能加载，首次工具调用返回可操作的 `matlab-missing` 错误 |
| `workspace` | 用户主目录 | MATLAB 的初始工作目录与子进程 cwd；只创建、不删除 |
| `dataDir` | `%DSH_HOME%\matlab-lazy-mcp`（`DSH_HOME` 未设时为 `~\.dsh\matlab-lazy-mcp`） | 可变运行数据目录；前置校验禁止设为盘符/共享根、用户主目录、Windows 目录（及其子目录）、`Program Files`、`APPDATA`、`LOCALAPPDATA`、`DSH_HOME` 或插件安装目录本身（`dataDir !== packageDir`），且 `<dataDir>\mcp-error-logs` 的 UTF-8 字节长度不得超过 **80 字节**（Windows `AF_UNIX` watchdog socket 路径上限） |
| `artifactsDir` | 内置 `vendor/matlab-agentic-toolkits/v1` | 官方 server 与扩展清单所在目录；仅排查问题时覆盖 |

相对路径按插件包目录解析；`~` 与 `~/...` 展开为用户主目录。

### 探测顺序

- **MATLAB**：`config.matlabExe` → `MATLAB_MCP_MATLAB_EXE` → `MATLAB_LAZY_MATLAB_EXE` → `MATLAB_ROOT\bin\matlab.exe` → `PATH` 上的 `matlab.exe` → `Program Files\MATLAB\R20*` 自动扫描（优先选取 `>= R2023a` 的最高版本）。找不到时不在加载阶段报错，而是在首次需要 MATLAB 的工具调用时返回可操作的错误并提示如何设置（例如 `C:\Program Files\MATLAB\R2025a\bin\matlab.exe`）；若显式配置的 `config.matlabExe` 不存在，加载时记录告警。
- 其他可用环境变量：`MATLAB_LAZY_WORKSPACE`、`MATLAB_LAZY_DATA_DIR`、`MATLAB_LAZY_ARTIFACTS_DIR`、`MATLAB_LAZY_SERVER_EXE`、`DSH_HOME`。`MATLAB_LAZY_SERVER_EXE` 指向的必须是官方 server 可执行文件。

### 配置示例

`cordis.patch.yml` 当前内置的默认配置：

```yaml
- insert:
    - id: dsh-matlab-lazy-mcp
      name: 'dsh-matlab-lazy-mcp'
      config:
        serverName: matlab
        idleTimeoutSeconds: 120
        tmpMaxSizeMiB: 128
```

按需追加 `matlabExe`、`workspace`、`dataDir`、`toolCallTimeoutMs`、`startupTimeoutMs` 等键即可。

## 运行机制

```text
DSH 会话 A ──stdio──▶ node dist/bridge/stdio-bridge.js ──┐
                                                         ├─ Windows Named Pipe
DSH 会话 B ──stdio──▶ node dist/bridge/stdio-bridge.js ──┘  (\\.\pipe\dsh-matlab-lazy-<hash>)
                                                            │
                                                            ▼
                                           node dist/daemon/main.js (单例守护进程)
                                             ├─ 发现缓存命中: initialize / tools/list / resources/list …
                                             ├─ 统一异步状态机: IDLE -> STARTING -> RUNNING -> STOPPING
                                             ├─ stdio ──▶ matlab-mcp-server.exe (官方 MCP server)
                                             │               └─ 连接 MATLAB 共享会话（本机 TCP）
                                             └─ (首个需要 MATLAB 的请求，single-flight)
                                                   └─▶ matlab.exe -nodesktop -noDisplayDesktop -wait
                                                         -r run('<dataDir>/boot/matlab_mcp_shared_boot.m')
```

1. **前置解析与注册**：插件加载时 `dist/index.js` 调用 `resolveRuntime()` 完成配置与路径前置校验（包括 `serverName` 正则、超时正整数上限、`dataDir !== packageDir`、`<dataDir>\mcp-error-logs` 80 字符上限），计算基于规范化 `dataDir` 的确定性命名管道路径 `\\.\pipe\dsh-matlab-lazy-<hash>`，随后通过 DSH 自身的 `process.execPath` 将 `dist/bridge/stdio-bridge.js` 注册为 stdio MCP 服务器。
2. **薄桥接与按需拉起单例 Daemon**：DSH 启动 `stdio-bridge.js` 后，bridge 尝试连接 `\\.\pipe\dsh-matlab-lazy-<hash>`；若守护进程尚未运行，以脱离进程（`detached: true, windowsHide: true`）方式拉起 `dist/daemon/main.js` 并等待管道就绪。bridge 提供双向背压流控，并在命中正在退出的旧守护进程时自动透明重连并重放首批未响应报文。多个 DSH 会话并发连接同一管道，由 OS 保证命名管道监听唯一性；孤儿守护进程在无客户端连接时按超时自动退出。
3. **发现缓存与懒加载**：守护进程维护发现缓存（指纹由官方 server 元数据与两份 extension 清单内容 SHA-256 组成，并有界淘汰非核心条目）。缓存命中时直接回答 `initialize`、`tools/list` 等元数据请求，**不启动官方 MCP server 也不启动 MATLAB**。
4. **统一状态机与 Single-Flight 启动**：首个真正需要 MATLAB 的请求（如 `tools/call`、`resources/read`、`prompts/get`、`completion/complete`）驱动状态机进入 `STARTING`：拉起官方 `matlab-mcp-server.exe`（传入 `--matlab-session-mode=existing`、`--initialize-matlab-on-startup=false`、`--disable-telemetry=true`、`--log-folder=<dataDir>/mcp-error-logs`、`--log-level=error`）与无窗口 MATLAB（运行暂存到 `<dataDir>/boot/matlab_mcp_shared_boot.m` 的引导脚本调用 `shareMATLABSession()`，并以原子方式写入就绪状态与防 PID 复用的进程记录）。并发到达的请求（含 `initialize` 与合成初始化）共享同一个启动 Promise，官方 server 发起的 `ping` 由守护进程直答，其余反向请求（如 `roots/list`）精确路由至活跃客户端并还原原始 ID。
5. **在途请求保护与空闲回收**：守护进程记录每个客户端的在途请求集合，并处理 `notifications/cancelled`。只要仍有在途请求（例如持续数分钟的 Simulink 仿真或代码生成，超过 120 秒），空闲回收定时器不会中止 MATLAB；全部在途请求完成后才重新计时，空闲满 `idleTimeoutSeconds`（默认 120 秒）后进入 `STOPPING` 停止共享 MATLAB 与官方 server，回到 `IDLE`。
6. **OS 级瞬时断连回收**：每个客户端对应一条独立的 Named Pipe 连接。客户端正常退出或 DSH 被异常终止时，Windows 内核立即关闭该管道句柄并触发 `close` 事件；一旦所有客户端连接均已断开，守护进程立即回收共享 MATLAB、官方 server 与状态文件，无需 `.lease` 租约文件、2 秒轮询 watchdog、`msvcrt` 字节锁或 `tasklist.exe` 轮询。
7. **共享 workspace 说明**：同一 `dataDir` 下的所有 DSH 会话共享同一个 MATLAB workspace，一个会话中的变量修改、`clear` 或崩溃会影响其他会话。需要工作区隔离时，请使用不同的 `dataDir` 与 `serverName` 分别配置。

## 运行数据与日志

插件自身不写持久化日志文件，仅在 Daemon 内存中保留 200 条有界诊断环形缓冲区。`dataDir` 下均为有限、有界的数据：

- `plugin-status.json`：插件每次加载时原子覆盖写入的诊断摘要（`pluginVersion`、`serverName`、`matlabExeFound`、`matlabExeSource`、`pipeName`、`skillsCount`、`skillNames`、`skillsDir`、`dataDir`、`updatedAt`），在守护进程或官方 server 异常退出/启动失败时同步写入结构化 `daemonDiagnostics`（含分类 `reason`、根因 `stderr`/日志尾部与最近事件）。
- `state/`：
  - 发现缓存文件（`gateway-cache.json`，v4；缓存 `initialize` / `tools/list` 等响应，并兼容客户端协议版本协商降级；损坏、版本过旧或指纹变化时自动忽略并重建）。
  - 本轮 MATLAB 引导状态文件（如 `shared_matlab.ready`、`shared_matlab.pid.json`、`shared_matlab.boot_status.txt` 等，退出回收时尽力清理）。
- `mcp-error-logs/`：官方 MATLAB MCP Server 的 error 级短命日志目录（路径长度受前置校验约束在 80 字符以内），启动前与退出后尽力删除。
- `tmp/`：官方 server 与 MATLAB 的临时数据。超过 `tmpMaxSizeMiB`（默认 128 MiB）时仅在 MATLAB 未运行或确认已退出后清理修改时间超过 6 小时的顶层条目；`0` 禁用。
- `boot/`：运行时暂存的引导脚本副本 `matlab_mcp_shared_boot.m`（单文件、覆盖更新）。

## 构建、测试与打包验证

```powershell
npm run typecheck                     # TypeScript 静态类型检查（tsc --noEmit）
npm run build                         # 编译 src/ 到 dist/
node --test test/                     # 运行契约、单元与 Named Pipe 并发/回归集成测试（离线 Mock）
npm run pack:check                    # 校验 npm 打包白名单（npm pack --dry-run）
npm pack --pack-destination dist      # 生成 dist/dsh-matlab-lazy-mcp-<version>.tgz
```

自动化测试全部离线运行，使用 Mock 桩进程验证状态机、协议帧解析、配置校验、Named Pipe 多客户端并发与异常断连回收，不启动真实 MATLAB；`test/smoke-launcher.mjs` 为可选的真实 MATLAB 冒烟脚本。

GitHub Actions 工作流（`.github/workflows/check.yml`）在 `windows-latest` + Node 20 上自动执行两个 Job：

1. `typecheck-and-test`：`npm ci` → `npm run typecheck` → `npm run build` → `node --test test/`。
2. `release-contents`：构建并校验 `package.json` 元数据、`npm pack --dry-run --json` 打包白名单（强制包含 `dist/index.js`、`dist/bridge/stdio-bridge.js`、`dist/daemon/main.js`、`launcher/matlab_mcp_shared_boot.m` 与官方 server 二进制，禁止打包 `test/` 及任何 `.py` 文件）以及私有路径扫描。

打包后的文件清单由 `package.json` 的 `files` 白名单控制：`dist/`、`launcher/matlab_mcp_shared_boot.m`、`skills/`（18 个）、`vendor/`（Windows 运行子集）、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`README.md`、`THIRD_PARTY_NOTICES.md`、`LICENSE`。

## 依赖

- `yaml`（`^2.9.1`，ISC）：解析技能 frontmatter；在 `dependencies` 中，安装插件时作为独立 npm 包获取，不随 tgz 打包。
- `@deepseek-ai/schemastery`（`>=3.20.0 <4`）：`Config` schema 运行时；在 `peerDependencies` 中，由 DSH profile 提供，不随 tgz 打包；仓库内 `devDependencies` 的 `^3.20.0` 仅用于本地类型检查与测试解析。
- `typescript`、`@types/node`：仅在 `devDependencies` 中用于编译与类型检查，不随运行时分发。

在 DSH 0.4.0-rc.1 中核对过：`mcpManager.register()` 与 `skills.register()` 都会把注册绑定到调用方插件的 fiber，插件卸载或 HMR 重载时自动撤销，不需要在 `apply` 里额外返回清理函数；`dsh.bundle.platforms` 声明为 `["win32"]`，`@deepseek-ai/schemastery` 3.21.0 兼容 `>=3.20.0 <4` 范围；并已针对 `@modelcontextprotocol/client` 2.2.0 的协议协商降级修复发现缓存与空闲回收（避免 `initialize` 与 `tools/list` 缓存键协议不一致导致官方 server 无法回收）。

## 许可

本插件自身代码采用 MIT 许可证，全文见 [`LICENSE`](LICENSE)。该许可仅适用于本插件自身代码，不适用于随包分发的第三方组件。

`vendor/` 下的 MathWorks 组件（MATLAB MCP Server 二进制、工具扩展清单及相关许可文件）以及 `skills/` 中的 MathWorks Agentic Toolkit 技能副本遵循各自许可条款，详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
