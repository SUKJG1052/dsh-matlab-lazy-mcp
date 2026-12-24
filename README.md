# DSH-MATLAB-Lazy-MCP

面向 Windows 的 DSH 插件：把 MathWorks 官方 MATLAB MCP Server 的运行文件、工具扩展清单和 18 个官方技能打包进一个 DSH 插件。MATLAB 不会随 DSH 启动：只有第一个真正需要 MATLAB 的 MCP 请求到来时才无窗口地冷启动一个共享 MATLAB 会话；空闲一段时间后回收，下次调用再冷启动。

> 本 README 中的行为均以当前仓库源码为依据。插件包名仍是 `dsh-matlab-lazy-mcp`，`cordis.patch.yml` 的行 id 不变；显示名与文档统一使用 **DSH-MATLAB-Lazy-MCP**。

## 功能

- **一个 MCP 服务器**：通过 DSH 的 `mcpManager` 注册名为 `matlab`（可配置）的 stdio 服务器，工具名形如 `mcp__matlab__*`。
  - 官方 server 内置 5 个核心工具：`detect_matlab_toolboxes`、`check_matlab_code`、`evaluate_matlab_code`、`run_matlab_file`、`run_matlab_test_file`（工具清单来自上游 `matlab-mcp-server` README；本仓库离线测试只实际调用了其中部分）。
  - 随包附带两份扩展清单：MATLAB 桌面控制 2 个工具（`read_matlab_desktop`、`control_matlab_desktop`，需要 R2025a+ 的 MATLAB 桌面）与 Simulink 9 个工具（`model_overview`、`model_read`、`model_edit` 等），共 16 个工具。
- **18 个官方技能**：`matlab-core` 6 个 + `model-based-design-core` 12 个（Simulink/Stateflow 建模、仿真、需求、审查、文档等），在插件加载时注册为 DSH runtime skills，不再依赖 `~/.dsh/skills` 里的手工副本。
- **懒启动**：加载插件只启动官方 `matlab-mcp-server.exe`，不启动 MATLAB。只有 `tools/call`、`resources/read`、`prompts/get`、`completion/complete` 这四类请求会触发 MATLAB 启动；`tools/list`、`initialize` 等照常立即响应。
- **无窗口**：MATLAB 以 `-nodesktop -noDisplayDesktop -wait` 后台启动，launcher、holder、官方 server 与 MATLAB 子进程都带 `CREATE_NO_WINDOW`，不会弹出终端窗口。
- **空闲回收**：默认 300 秒无 MATLAB 请求且无在途请求时停止 MATLAB；DSH 连接关闭时由最后一个连接回收。
- **多连接共享**：同一 `dataDir` 下多个 DSH 会话共享一个 MATLAB 会话；会话切换时的跨进程锁只在启动、停止、清理这几个临界区持有，不会因为某个 DSH 连接长期打开就阻塞其他连接。
- **临时数据清理**：`tmp/` 超过 128 MiB 时，只删除修改时间超过 6 小时的顶层条目；只在 MATLAB 启动前或确认 MATLAB 已退出后执行。
- **不保留插件自身日志**：launcher/holder/MATLAB 的 stdout、stderr 全部丢弃；只有官方服务器无法关闭的 error 级短命日志目录 `mcp-error-logs/` 会在启动前和退出后尽力删除。

## 环境要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows（`os: win32`；依赖 `CREATE_NO_WINDOW`、`taskkill`、`msvcrt` 锁） |
| MATLAB | **R2023a 或更高版本**。插件固定使用 `--matlab-session-mode=existing`，该模式从 R2023a 起支持 |
| Simulink | Simulink 工具与 12 个 Simulink 技能需要 Simulink（官方要求 R2023a+）；MATLAB 技能本身不强制 |
| MATLAB Add-Ons | `MATLAB MCP Server Toolbox`、`MATLAB Agentic Toolkit`（MATLAB Core Tools）、`Simulink Agentic Toolkit` |
| Python | 3.x，供 launcher 运行；`WindowsApps` 下的商店别名与 0 字节文件会被忽略 |
| DSH | `engines.dsh` 声明为 `^0.3.0-rc.4 \|\| ^0.4.0-alpha.1`，即 `>=0.3.0-rc.4 <0.4.0-0` 与 `>=0.4.0-alpha.1 <0.5.0-0` 两条相邻大版本线；0.5.0 起拒绝 |

本机实际安装的 Add-On 目录名（boot 脚本按前缀匹配并选取最高版本，版本号不必一致）：

- `MATLABMCPServerToolbox@0.5.0`（提供 `shareMATLABSession`）
- `MATLABAgenticToolkit0x3AMATLABCoreTools@0.1.0`
- `Simulink_Agentic_Toolkit@1.0.38`

官方 MCP server 与扩展清单的版本信息见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

## 安装

插件发布在 GitHub：[SUKJG1052/dsh-matlab-lazy-mcp](https://github.com/SUKJG1052/dsh-matlab-lazy-mcp)。

源码中的版本号是 `1.0.0-alpha.3`（DSH 0.4.0-alpha.1 适配版）。**`v1.0.0-alpha.3` 这个 Release 标签尚未发布**，因此下面三条安装命令暂时无法使用；在它发布之前，请安装已发布的 `v1.0.0-alpha.2`，或改用本节的[从本地源码目录安装（link）](#从本地源码目录安装link)。

### 安装前确认

- 已按[环境要求](#环境要求)装好 MATLAB R2023a+、Simulink 与三个 Add-On。MATLAB 不必加入 PATH，插件会按[探测顺序](#探测顺序)自动查找，也可以在配置里写 `matlabExe`。
- profile 里没有其他占用 `matlab` 的插件或配置；如有，先看本节末尾的「与旧插件冲突」。

### 从 GitHub 安装

1. 在 DSH 左侧栏打开 **插件**。
2. 点击页面右上角的 **+ 添加插件**（点按钮右侧箭头再选 **安装第三方插件** 会打开同一个对话框），在对话框的输入框中填入 GitHub 地址，下面两种填法任选其一：

   - 指定 Release 标签的仓库地址（推荐，版本固定）：

     ```text
     github:SUKJG1052/dsh-matlab-lazy-mcp#v1.0.0-alpha.3
     ```

     > 待发布：`v1.0.0-alpha.3` 标签尚未创建。发布前请改用 `#v1.0.0-alpha.2`。

   - 或者直接填 Release 附件的下载链接：

     ```text
     https://github.com/SUKJG1052/dsh-matlab-lazy-mcp/releases/download/v1.0.0-alpha.3/dsh-matlab-lazy-mcp-1.0.0-alpha.3.tgz
     ```

     > 待发布：该 Release 附件同样尚未上传。发布前请把路径中的 `v1.0.0-alpha.3` / `1.0.0-alpha.3` 换回 `v1.0.0-alpha.2` / `1.0.0-alpha.2`。

不打开界面时，也可以用命令行安装（把 `YOUR_PROFILE` 换成你的 profile 名，例如 `desktop`）：

```powershell
dsh plugin --profile YOUR_PROFILE add github:SUKJG1052/dsh-matlab-lazy-mcp#v1.0.0-alpha.3
```

> 待发布：`v1.0.0-alpha.3` 标签尚未创建，这条命令现在会失败；发布前请改用 `#v1.0.0-alpha.2`。

### 从本地源码目录安装（link）

开发或本地调试时，可以把 profile 直接指向这份源码目录，改代码后无需重新打包：

```json
{
  "dependencies": {
    "dsh-matlab-lazy-mcp": "link:C:/path/to/dsh-matlab-lazy-mcp"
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

1. **源码版需要运行时依赖**。源码的 `index.js` 会 `import '@deepseek-ai/schemastery'`，`lib/skills.js` 会 `import 'yaml'`。这些包来自仓库自己的 `node_modules/`，而该目录在 `.gitignore` 里——**重新 clone 或清理后必须先 `npm install`**，否则 link 安装会因找不到这两个包而加载失败。
2. **patch 行的 `id` 与 `name` 必须与包名一致**。包名是 `dsh-matlab-lazy-mcp`（不是旧的自包含包名 `@local/dsh-matlab-lazy-mcp-standalone`）。若在 `cordis.patch.yml` 里用旧 `id` / `name` 覆盖配置，该 patch 会匹配不到行而被静默跳过，你改的 `workspace` / `dataDir` 就不会生效。

### 安装后检查

新开一个会话，确认：

- 工具列表中出现 16 个 `mcp__matlab__*` 工具；
- 技能列表中出现 18 个技能（如 `matlab-review-code`、`simulink-build-model`、`stateflow-apply-layout`）。

此时 MATLAB 还没有启动。第一次调用需要 MATLAB 的工具时，它才会无窗口地在后台启动；空闲 300 秒后自动退出。

### 与旧插件冲突

默认 `serverName: matlab`。如果 profile 里已有其他插件或配置注册了 `matlab`（例如旧的自包含包 `@local/dsh-matlab-lazy-mcp-standalone`，或手工添加的 `mcp-server-matlab` 行），DSH 会在加载时报冲突。先停用旧插件，或把本插件的 `serverName` 改成唯一名字（工具前缀随之变为 `mcp__<serverName>__*`）。

从旧的自包含包迁到本包时，包名会由 `@local/dsh-matlab-lazy-mcp-standalone` 变为 `dsh-matlab-lazy-mcp`；`package.json` 的 `dependencies`、`dsh.profile.bundles` 以及 `cordis.patch.yml` 里对应的 `id` / `name` 三处都要同步改，否则旧的 patch 覆盖会失效。

## 配置

插件通过 `index.js` 导出 `Config`（schemastery schema），DSH 设置页可据此渲染表单。全部 10 个键：

| 键 | 默认值 | 说明 |
|---|---|---|
| `serverName` | `matlab` | MCP 服务器名与工具命名空间；须匹配 `[A-Za-z0-9_-]{1,32}`，且不能与其他已配置/已注册服务器重名 |
| `idleTimeoutSeconds` | `300` | 空闲回收秒数，非负数；`0` 禁用空闲回收 |
| `tmpMaxSizeMiB` | `128` | `tmp/` 清理阈值（MiB），非负数；`0` 禁用清理 |
| `toolCallTimeoutMs` | `600000` | 传给 DSH MCP 客户端的单次工具调用超时（毫秒，正整数） |
| `startupTimeoutMs` | `180000` | 传给 DSH MCP 客户端的启动超时（毫秒，正整数） |
| `pythonPath` | 自动探测 | 运行 launcher 的 `python.exe` |
| `matlabExe` | 自动探测 | `matlab.exe` 完整路径；缺失时插件仍能加载，首次工具调用返回可操作的 `matlab-missing` 错误 |
| `workspace` | 用户主目录 | MATLAB 的初始工作目录与子进程 cwd；只创建、不删除 |
| `dataDir` | `%DSH_HOME%\matlab-lazy-mcp`（`DSH_HOME` 未设时为 `~\.dsh\matlab-lazy-mcp`） | 可变运行数据目录；必须是专用目录，不能是盘符/共享根、用户主目录、Windows 目录或 `DSH_HOME` 本身 |
| `artifactsDir` | 内置 `vendor/matlab-agentic-toolkits/v1` | 官方 server 与扩展清单所在目录；仅排查问题时覆盖 |

相对路径按插件包目录解析；`~` 与 `~/...` 展开为用户主目录。

### 探测顺序

- **Python**：`config.pythonPath` / 环境变量 `MATLAB_LAZY_PYTHON` → `py -3` 启动器报告的 `sys.executable` → `%LOCALAPPDATA%\Programs\Python\Python3*`（版本降序）→ `PATH` 上的 `python3.exe` → `PATH` 上的 `python.exe`。全部失败时加载插件直接报错，错误里列出尝试过的来源。
- **MATLAB**：`config.matlabExe` → `MATLAB_MCP_MATLAB_EXE` → `MATLAB_LAZY_MATLAB_EXE` → `MATLAB_ROOT\bin\matlab.exe` → `PATH` 上的 `matlab.exe`。找不到时不在加载阶段报错，而是在首次工具调用时返回 `matlab-missing` 错误并提示如何设置。
- 其他可用环境变量：`MATLAB_LAZY_WORKSPACE`、`MATLAB_LAZY_DATA_DIR`、`MATLAB_LAZY_ARTIFACTS_DIR`、`MATLAB_LAZY_SERVER_EXE`、`DSH_HOME`。`MATLAB_LAZY_SERVER_EXE` 指向的必须是官方 server 可执行文件。

### 配置示例

`cordis.patch.yml` 当前内置的默认配置：

```yaml
- insert:
    - id: dsh-matlab-lazy-mcp
      name: 'dsh-matlab-lazy-mcp'
      config:
        serverName: matlab
        idleTimeoutSeconds: 300
        tmpMaxSizeMiB: 128
```

按需追加 `matlabExe`、`pythonPath`、`workspace`、`dataDir`、`toolCallTimeoutMs` 等键即可。

## 运行机制

```
DSH  ──stdio──▶  python launcher (stdio 代理, 每连接一个)
                    │
                    ├─stdio──▶ matlab-mcp-server.exe  (官方 MCP server)
                    │             └─ 连接 MATLAB 的共享会话（TCP，本机）
                    └─(首个 MATLAB 请求)─▶ holder (--hold, 脱离进程)
                                              └─▶ matlab.exe -nodesktop -noDisplayDesktop -wait -r run('<dataDir>/boot/matlab_mcp_shared_boot.m')
```

1. 插件加载时 `lib/runtime.js` 解析路径、创建 `dataDir` 下的目录（`boot/`、`state/`、`tmp/` 等），把 python launcher 注册给 DSH。
2. launcher 启动官方 server，参数包括 `--matlab-session-mode=existing`、`--initialize-matlab-on-startup=false`、两份 `--extension-file`、`--disable-telemetry=true`、`--log-folder=<dataDir>/mcp-error-logs`、`--log-level=error`，并把 `TEMP`/`TMP` 指向 `dataDir/tmp`。
3. 首个需要 MATLAB 的请求到来时，launcher 先看共享会话是否已健康（`sessionDetails.json` 中的 PID 存活且端口可连）。不健康则拉起 holder；holder 把 `matlab_mcp_shared_boot.m` 暂存到 `dataDir/boot/` 后启动 MATLAB，boot 调用 `shareMATLABSession()`，并写 `state/shared_matlab.ready`、`boot_status.txt`、`pid.json`、`holder.json`。
4. 后续 MATLAB 请求复用同一会话。MCP 报文按字节原样转发，只有带 `id` 的响应才清除“在途”标记；`notifications/cancelled` 会解除对应在途请求对空闲回收的阻塞。
5. 官方 `mcp-error-logs/` 在 server 启动前与退出后删除；MATLAB 停止后按阈值清理 `tmp/`；最后删除本轮状态文件。

### 多连接与回收

同一个 `dataDir` 可以同时服务多个 DSH 会话：每个会话有自己的 launcher 进程，但共用同一个 MATLAB 会话。

- **互不阻塞**：跨进程锁只在启动前清理、启动、停止、退出回收这几个短暂时刻持有，不随连接长期占用。后到的 DSH 会话可以直接完成 MCP 握手，并在需要时自行启动或复用 MATLAB；如果已有会话正在启动 MATLAB，新会话等待它就绪，不会重复启动第二份。
- **有人在用就不停**：每个连接在 `state/launchers/<pid>.lease` 留下活动记录，发出 MATLAB 请求或收到响应时刷新。某个连接空闲满 `idleTimeoutSeconds` 时，只要还有其他连接在空闲窗口内用过 MATLAB，就只是顺延自己的空闲计时，不停止共享会话。
- **最后一个离开才回收**：连接关闭时先注销自己的活动记录。还有别的连接在线就不停 MATLAB，避免关掉别人正在用的 workspace；最后一个连接关闭时才停止 MATLAB，与谁最先启动无关。
- **异常退出也能回收**：holder 进程已不存在但 MATLAB 仍存活时（例如 DSH 被强制结束），下一次空闲回收或退出回收会结束该 MATLAB 进程并清理状态文件；新会话启动时若发现上一代 holder 仍存活，会先结束它再启动。
- **共享 workspace 的代价**：所有连接操作同一个 MATLAB workspace，一个连接里的变量修改、`clear` 或崩溃会影响其他连接。需要隔离时，请用不同的 `dataDir` 与 `serverName` 再配一份。

## 运行数据与日志

插件自身不写持久日志。`dataDir` 下都是有限、有界的数据：

- `plugin-status.json`：插件每次加载时覆盖写入的诊断信息（`serverName`、是否找到 MATLAB、技能数量与名称、`skillsDir`、`dataDir`、`updatedAt`）。
- `state/`：
  - 本轮状态（尽力删除，被占用或进程异常退出时可能残留，下次启动前清扫）：`shared_matlab.ready`、`shared_matlab.stop`、`shared_matlab.pid.json`、`shared_matlab.holder.json`、`shared_matlab.boot_status.txt`（每轮首写截断，只记 `BOOTING` → `SHARE_OK`/`SHARE_ERROR`）。
  - 设计内保留：`shared_matlab.cleanup.txt`（清理状态，单行有界 JSON，覆盖写、不追加、≤1 KiB，记录 `matlab-running`、`stop-timeout`、`orphan-stopped`、`stop-busy` 等原因）、`shared_matlab.gen`（会话代次整数）、`shared_matlab.launcher.lock`（1 字节 NUL 占位，`msvcrt` 字节锁随进程退出由系统释放）。
  - `launchers/<pid>.lease`：每个存活 launcher 连接的租约；退出时删除，死进程的租约在下次扫描时清除。
- `mcp-error-logs/`：官方 MATLAB MCP Server 的 error 级短命日志目录。该文件日志由官方 server 写入、插件无法关闭；launcher 在启动前与退出后尽力删除（带重试）。Windows 上被占用的文件可能暂时删不掉，属于尽力而为。
- `tmp/`：官方 server 与 MATLAB 的临时数据。超过 `tmpMaxSizeMiB`（默认 128 MiB）时仅在 MATLAB 未运行或已确认退出后清理，且只删修改时间超过 6 小时的顶层条目；较新的条目保留，`0` 禁用。
- `boot/`：运行时暂存的引导脚本副本 `matlab_mcp_shared_boot.m`（单文件、覆盖更新）。

## 打包与验证

```powershell
npm run pack:check                                   # npm pack --dry-run
npm pack --pack-destination dist                     # 生成 dist/dsh-matlab-lazy-mcp-<version>.tgz
node --test test/                                    # Node 契约测试（38 项）
python -m unittest discover -s test -p "test_*.py"   # Python launcher 测试（34 项）
```

测试全部离线，使用桩 MATLAB 与桩 MCP server，不启动真实 MATLAB；`test/smoke-launcher.mjs` 是可选的真实 MATLAB 冒烟脚本，默认不随 unittest 运行。打包后的文件清单由 `package.json` 的 `files` 控制：`index.js`、`lib/`、`launcher/` 两个文件、`skills/`（18 个）、`vendor/`（Windows 运行子集）、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`README.md`、`THIRD_PARTY_NOTICES.md`、`LICENSE`。

## 依赖

- `yaml`（`^2.9.1`，ISC）：解析技能 frontmatter；在 `dependencies` 中，安装插件时作为独立 npm 包获取，不随 tgz 打包。
- `@deepseek-ai/schemastery`（`>=3.20.0 <4`）：`Config` schema 运行时；在 `peerDependencies` 中，由 DSH profile 提供，不随 tgz 打包；仓库内 `devDependencies` 的 `^3.20.0` 仅用于本地测试解析。

在 DSH 0.4.0-alpha.1 的源码中核对过：`mcpManager.register()` 与 `skills.register()` 都会把注册绑定到调用方插件的 fiber，插件卸载或 HMR 重载时自动撤销，不需要在 `apply` 里额外返回清理函数。

## 许可

本插件自身代码采用 MIT 许可证，全文见 [`LICENSE`](LICENSE)。该许可仅适用于本插件自身代码，不适用于随包分发的第三方组件。

`vendor/` 下的 MathWorks 组件（MATLAB MCP Server 二进制、工具扩展清单及相关许可文件）以及 `skills/` 中的 MathWorks Agentic Toolkit 技能副本遵循各自许可条款，详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
