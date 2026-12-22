# dsh-matlab-lazy-mcp — Windows-first Self-Contained MATLAB MCP for DSH

**定位**：Windows 离线优先｜自带官方 Windows 运行时子集｜首个真实调用才冷启动 MATLAB｜无请求 300s 自动停｜tmp 超 128 MiB 清理｜不保留自建日志（仅有限运行状态与官方服务器短命错误日志，尽力清理）｜无窗口。

## 适合谁 / 不适合谁

**适合**：
- Windows，仅 Windows
- 已装 MATLAB R2021a+ 且已装 3 个 Add-Ons：`MATLABMCPServerToolbox`、`MATLABAgenticToolkit@MATLABCoreTools`、`Simulink_Agentic_Toolkit`
- 需要离线可用、不想 MATLAB 常驻、希望空闲自动回收与 tmp 限额清理
- 接受单共享会话（同一 DSH 多对话共享一个 MATLAB workspace）

**不适合**：
- macOS / Linux
- 需要完整设置页、一键镜像下载的平台级插件

## 三步安装

1. **前置**：装 MATLAB 并在 Add-Ons 装 3 个工具箱。确保 `matlab.exe` 在 `config.matlabExe` / 环境变量 `MATLAB_MCP_MATLAB_EXE` / `MATLAB_LAZY_MATLAB_EXE` / `MATLAB_ROOT\bin\matlab.exe` / `PATH` 可被发现。
2. **安装插件**：DSH → Plugins → Add plugin → 选择 `dsh-matlab-lazy-mcp-1.0.0-alpha.1.tgz`。
3. **检查**：新会话应出现 16 个 `mcp__matlab__*` 工具与 18 个技能。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `serverName` | `matlab` | MCP 命名空间 |
| `idleTimeoutSeconds` | `300` | 空闲后停止 MATLAB；`0` 禁用 |
| `tmpMaxSizeMiB` | `128` | tmp 清理上限；`0` 禁用 |
| `matlabExe` | 自动探测 | 探测链见前置；找不到抛可操作错误 |
| `pythonPath` | 自动探测 | 运行 launcher 的 Python |
| `workspace` | 用户 HOME | 初始工作目录 |
| `dataDir` | `%DSH_HOME%\matlab-lazy-mcp` | 运行数据目录 |

示例 `cordis.patch.yml`：

```yaml
- id: dsh-matlab-lazy-mcp
  name: 'dsh-matlab-lazy-mcp'
  config:
    serverName: matlab
    idleTimeoutSeconds: 300
    tmpMaxSizeMiB: 128
```

## 限制

- 仅 Windows（`CREATE_NO_WINDOW` / `tasklist` / `taskkill`）
- 仅本机 stdio，不作 HTTP
- 不包含 MATLAB 本体或 .mltbx，需自备
- 单 DSH 单 matlab，多对话共享 workspace

## 依赖

- `yaml`（`^2.9.1`，ISC）：解析技能 frontmatter；声明在 `dependencies`，安装时作为独立 npm 包获取，不随本插件的 tgz 打包。
- `@deepseek-ai/schemastery`（`>=3.20.0 <4`）：Config schema 运行时；声明在 `peerDependencies`，由 DSH profile 提供，不随 tgz 打包；仓库内 `devDependencies` 的 `^3.20.0` 仅用于本地测试解析。

第三方许可声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

## 日志与运行数据

插件自身不写持久日志文件；插件管理的运行数据位于 `dataDir` 下，为有限、有界的数据：

- `state/`：共享会话的有限状态与协调文件，按停止时的处理分两类：
  - 拆除时清理（尽力而为）：`shared_matlab.ready`、`shared_matlab.stop`、`shared_matlab.pid.json`、`shared_matlab.holder.json` 由 holder 收尾按代次尽力删除，`shared_matlab.boot_status.txt` 另行尽力删除。被占用或进程异常退出时可能残留，不保证当次删净；下一轮会话启动前会尝试清扫这些陈旧文件，新会话的 READY/PID/HOLDER 会按新代次重新写入，`boot_status.txt` 每轮首写截断覆盖，只记录本轮 `BOOTING` → `SHARE_OK`/`SHARE_ERROR`，不跨轮累积。
  - 设计内保留（正常停止也不删除）：`shared_matlab.cleanup.txt`（清理状态：有界单行 JSON，覆盖写、不追加、不删除，≤1 KiB，记录清理跳过原因等；若已写入则保留）、`shared_matlab.gen`（只保存一个整数，用于会话代次连续性）、`shared_matlab.launcher.lock`（空锁占位文件，仅 1 个 NUL 字节、不保存业务数据；`msvcrt.locking` 字节锁随进程退出由 OS 释放，文件保留）。因此正常停止不会清空 `state/`：`cleanup.txt`（若已写入）、`gen`、`launcher.lock` 均保留。
- `mcp-error-logs/`：官方 MATLAB MCP Server 的 error 级短命日志目录。该文件日志由官方服务器写入，插件无法关闭；launcher 在启动前与服务器退出后尽力删除该目录（带重试）。Windows 上被占用的文件可能暂时无法删除，这属于尽力而为，不保证当轮一定清空，后续启动/退出时会再次尝试清理。
- `tmp/`：官方服务器与 MATLAB 的临时数据。超过 `tmpMaxSizeMiB`（默认 128 MiB）时触发清理，仅删除修改时间超过 6 小时的条目；未超龄条目保留，`0` 禁用清理。
- `boot/`：运行时暂存的引导脚本副本（`matlab_mcp_shared_boot.m`，单文件、覆盖更新）。

## 打包

```powershell
npm run pack:check
npm pack --pack-destination dist
```

## 许可

本插件自身代码采用 MIT 许可证，全文见 [`LICENSE`](LICENSE)。该 MIT 许可仅适用于本插件自身代码，不适用于随包分发的第三方组件。

`vendor/` 下的 MathWorks 组件（MATLAB MCP Server 二进制、工具扩展清单及相关许可文件）以及 `skills/` 中的 MathWorks Agentic Toolkit 技能副本遵循其各自的许可条款，详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。运行时 npm 依赖 `yaml` 的 ISC 许可声明也收录于同一文件。
