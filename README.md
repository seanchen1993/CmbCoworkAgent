# CMBDevClaw

基于 `Electron + React + TypeScript + DeepAgents/LangChain` 的本地 AI Agent 桌面应用，面向工程研发场景，提供对话式协作、工作区读写、命令执行、技能系统、MCP 扩展、定时任务、心跳巡检与远端机器人联动能力。

![CMBDevClaw screenshot](docs/screenshot.png)

> [!CAUTION]
> 应用可执行本地命令并读写工作区文件。请仅在可信项目目录中使用，并在高风险命令前进行审批确认。

## 核心功能

| 模块 | 能力 |
| --- | --- |
| 多线程对话 | 线程创建/切换/重命名/删除，首条消息自动生成标题，流式输出 |
| 工作区管理 | 绑定线程工作目录、文件树浏览、代码/图片/PDF 预览、Git Worktree 创建与提交 |
| Agent 执行 | 基于 DeepAgents + LangChain 的工具调用，支持文件操作、命令执行、子代理、浏览器工具 |
| 安全执行 | 命令安全分级（safe/needs_approval/forbidden）、审批缓存、永久规则、沙箱模式 |
| 技能系统 | 内置与自定义技能加载、启停、上传（`.md/.zip`）、删除；在线技能提案与确认 |
| MCP 扩展 | MCP 连接器管理、连通性测试、懒加载工具检索 |
| 插件系统 | 插件安装（ZIP/目录）、启停、卸载；插件内 `skills` 与 `.mcp.json` 自动注册 |
| Hook 系统 | 全局、工作区、插件、技能 Hook；支持 Claude Code hooks settings、`SKILL.md` frontmatter、`once`、`onBlock` 与强制修订/停止 |
| 自优化 | Trace 收集与回放、候选技能生成、审批后写回技能目录 |
| 定时任务 | 按频率自动触发 Agent 执行（once/manual/hourly/daily/weekdays/weekly/interval） |
| Heartbeat | 固定线程心跳巡检、`HEARTBEAT.md` 驱动、静默 ACK 过滤与通知 |
| Memory | 本地记忆文件管理、索引检索、启停控制 |
| ChatX 机器人 | WebSocket 收消息、Agent 处理、HTTP 回传结果，支持多机器人并发配置 |
| 可视化视图 | Thread 视图、Kanban 视图、自定义中心（技能/MCP/插件/沙箱/自优化等） |

## 技术架构

### 分层设计

1. **Renderer（React）**
   - 负责 UI、交互与状态管理（`zustand` + Thread Context）
   - 通过 `window.api` 访问主进程能力

2. **Preload（contextBridge）**
   - 对 IPC 通道做统一封装
   - 按业务域暴露 API：`agent / threads / models / workspace / skills / mcp / sandbox / optimizer ...`

3. **Main（Electron）**
   - IPC 路由层：`src/main/ipc/*`
   - Agent Runtime：`src/main/agent/runtime.ts`
   - 服务层：`scheduler / heartbeat / chatx / workspace-watcher / notify`
   - 持久化层：`sql.js + 文件存储（~/.cmbcoworkagent）`

### 运行链路

```mermaid
flowchart LR
  U[User] --> R[Renderer React]
  R --> P[Preload contextBridge]
  P --> I[IPC Handlers]
  I --> AR[Agent Runtime]
  I --> SVC[Background Services]
  AR --> LS[LocalSandbox]
  AR --> MCP[MCP Client]
  AR --> SK[Skills]
  AR --> MEM[Memory Tools]
  AR --> CP[Per-thread Checkpointer]
  I --> DB[(sql.js threads DB)]
  I --> ST[(~/.cmbcoworkagent JSON/MD)]
  SVC --> AR
  SVC --> I
```

## 关键模块说明

| 路径 | 说明 |
| --- | --- |
| `src/main/index.ts` | Electron 主进程入口，窗口生命周期、IPC 注册、后台服务启动 |
| `src/preload/index.ts` | 渲染进程 API 桥接 |
| `src/main/agent/runtime.ts` | Agent 组装：模型、工具、技能、MCP、记忆、checkpointer、沙箱 |
| `src/main/agent/local-sandbox.ts` | 文件与命令执行后端、Windows 沙箱适配、Hook 执行 |
| `src/main/agent/tool-orchestrator.ts` | 审批编排与执行策略（命令/文件写入审批） |
| `src/main/agent/exec-policy.ts` | 命令安全策略引擎（危险命令识别） |
| `src/main/ipc/*.ts` | 各业务域 IPC：线程、模型、工作区、技能、MCP、插件、任务、心跳、沙箱、优化等 |
| `src/main/services/*.ts` | 定时调度、心跳、ChatX、通知、标题生成等服务 |
| `src/main/storage.ts` | 本地配置与业务数据文件读写 |
| `src/main/db/index.ts` | sql.js 线程元数据存储 |
| `src/renderer/src/App.tsx` | 顶层布局（Thread / Kanban / Customize） |
| `src/renderer/src/components/customize/*` | 自定义中心各能力面板 |
| `docs/chatx-im-robot-api-compact-reference.md` | 招乎 IM 机器人接口能力精简参考，供 Agent 和开发快速检索 |
| `docs/chatx-unified-builtin-robot-v1-design.md` | ChatX 统一内置机器人 V1 架构、协议、安全与 clean-cut 改造方案 |
| `docs/chatx-project-feature-binding-v1-design.md` | 统一机器人绑定 Project Mode Feature 的领域模型、运行链路与生命周期设计 |
| `docs/chatx-unified-bot-collaboration-brief.md` | ChatX 方案的多智能体协作上下文、并行评审任务与交付模板 |
| `docs/claude-code-push-commit-tech-reference.md` | Claude Code `commit/push` 技术方案分析与本项目落地参考 |

## 数据存储

应用主数据目录默认为 `~/.cmbcoworkagent`。Windows 首次启动时可以选择其他本地固定 NTFS 磁盘上的文件夹。已有用户在 **自定义设置 → 存储管理 → 更改位置并迁移** 中选择父目录，应用会创建 `CmbCoworkAgentData` 子目录，重启后复制并校验会话、附件和其他业务数据。

Windows 上的知识库同步会为 Git 启用长路径。如果已安装的 Git 仍提示知识库路径过长，可在同一磁盘选择层级较浅的数据目录，完成迁移后重新同步。同步失败时已有知识库保留在原处。

设置生效后，新会话的检查点继续写入所选目录。已有外部项目仍从原项目目录打开。

可选的父目录例如 `D:\应用数据`。应用将在其中创建 `CmbCoworkAgentData`。Windows 上的 SQLite 会话库、检查点和恢复文件支持超过 260 字符的路径。安装目录及更新程序使用的同名 `.bak`、`.new`、`.failed`、`.restore` 目录需留给更新和回滚。

迁移完成后，先打开历史会话和附件，再回到存储管理选择 **释放旧副本**。使用了工作区命令 Hook 的项目，首次在新位置运行前需要重新确认信任。应用会保留无法核验的文件。目标盘离线时，启动恢复界面可用于重试。存储管理也能统计目录占用，并预览和清理超过 30 天的已处理或已跳过 Git 归档。

部署设置了 `CMB_COWORK_AGENT_HOME` 时，设置页显示实际目录。单独配置的跟踪目录、Electron 配置和系统临时文件仍使用各自的位置。

- `cmbcoworkagent.sqlite`：线程元数据数据库（SQLite）
- `threads/*.sqlite`：按线程的 LangGraph checkpoint
- `custom-models.json`：模型配置
- `settings.json`：应用运行设置，支持打包后修改 Bot 上下文预算
- `mcp-connectors.json`：MCP 连接器
- `plugins.json` + `plugins/`：插件元数据与内容
- `scheduled-tasks.json` + `task-runs.json`：定时任务配置与执行记录
- `heartbeat-config.json` + `HEARTBEAT.md`：心跳配置与内容
- `chatx-config.json`：机器人配置
- `sandbox-settings.json` + `approval-rules.json`：沙箱模式与审批规则
- `memory/`：记忆文件与索引
- `traces/`：默认使用系统用户密钥加密的 Agent Trace；机制与配置见 [Trace 本地存储安全](docs/trace-local-storage-security.md)
- `logs/`、`hooks/log/`：统一执行敏感字段脱敏；规则见 [本地日志敏感信息脱敏](docs/log-redaction-security.md)

### Bot 上下文预算

打包后的应用从当前业务数据目录读取 `settings.json`。Windows 用户可以在存储管理中查看实际目录。macOS 默认使用 `~/.cmbcoworkagent/settings.json`。

退出应用后，在现有 JSON 对象中增加或修改以下字段，保留其他配置项，再重新启动应用，无需重新打包：

```json
{
  "botContextBudgetTokens": 500000
}
```

单位为 token，接受不少于 16000 的整数；未配置、值不合法或文件读取失败时使用 500000，异常会记录日志。
Bot 私聊、群聊及独立任务共用此预算，普通会话不变。实际预算取配置值与模型窗口的较小值，
通常在约 75% 时压缩（500K 对应约 375K），最大输出预留可能使压缩更早发生。
它控制提前压缩，不会删除聊天记录，也不是对每次请求强制截断。每次 Bot 运行读取配置，正在执行的运行沿用开始时的预算。

## 项目结构

```text
src/
  main/               # Electron 主进程、IPC、Agent Runtime、服务、存储
  preload/            # contextBridge API 暴露
  renderer/           # React 前端
    src/components/   # chat/sidebar/panels/customize/kanban/tabs/ui
skills/               # 内置技能
resources/            # 平台资源与二进制
tests/                # 测试用例（当前示例：diff panel）
```

## 快速开始

### 环境要求

- Node.js `>=18 <24`
- Windows 环境必须使用 Node.js `20.x`
- npm `>=10`

### 本地开发

```bash
npm install
npm run dev
```

### 打包构建

```bash
npm run build
npm run dist
```

Windows 打包会下载并校验固定版本的 MinGit，供系统 Git 较旧时执行任务提交。安装包包含完整的 MinGit 及其许可证。使用旧版 Git 进行本地开发或 E2E 测试前，运行 `npm run prepare:task-commit-git` 准备同一份运行时。[Git for Windows 官方发行包](https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.1)

Apple Silicon Mac（ARM64，macOS 13+）本地可使用 `npm run dist:mac` 生成 DMG 和应用 ZIP；CI、签名、公证及包内校验说明见 [macOS 打包说明](docs/macos-packaging.md)。

macOS ARM64 也可通过 **Build Electron App** 构建面向在线更新的完整应用 ZIP 与元数据清单，并复用应用内“检查更新”完成下载、重启和整包替换；发布配置与验收步骤见 [macOS 在线更新发布](docs/macos-online-update.md)。

## 常用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 启动开发环境（electron-vite） |
| `npm run build` | 构建 main/preload/renderer |
| `npm run dist` | 构建并使用 electron-builder 打包 |
| `npm run dist:mac` | 构建 ARM64 macOS DMG 和应用 ZIP（ad-hoc 签名） |
| `npm run test:mac-package -- /path/to/App.app` | 验证 macOS 包并启动窗口、终端 IPC |
| `npm run lint` | ESLint 检查 |
| `npm run typecheck` | TS 类型检查（node + web） |
| `npm run format` | Prettier 格式化 |

## 开发者工具日志开关（F12）

渲染进程日志在 DevTools Console 中默认关闭，不会持续打印。需要排查问题时，可在 F12 Console 手动执行：

| 命令 | 作用 |
| --- | --- |
| `window.logOn()` | 开启日志打印 |
| `window.logOff()` | 关闭日志打印 |
| `window.logState()` | 查看当前是否开启（`true/false`） |

也可以通过 `.env` 控制启动时默认状态：

- `VITE_CONSOLE_LOG_DEFAULT_ON=true`：默认开启日志打印
- 不配置或设为 `false`：默认关闭日志打印

## 环境变量

`.env` 示例（按需配置）：

| 变量 | 说明 |
| --- | --- |
| `VITE_API_BASE_URL` | 后端 API 基地址（市场、版本、上报等） |
| `VITE_RENDER_URL` | 可选：渲染进程远端地址 |
| `VITE_CHATX_WS_URL` | ChatX WebSocket 地址 |
| `VITE_CHATX_HTTP_URL` | ChatX HTTP 回调地址 |
| `VITE_CHATX_CHANNEL` | ChatX channel |
| `VITE_CHATX_CALLBACK_URL` | 机器人平台回调地址基址 |
| `VITE_UNIFIED_IM_GATEWAY_WS_URL` | 内置统一机器人 Desktop WSS 默认地址，当前为 `wss://devclaw-im-gateway.paasst.cmbchina.cn/ws/desktop`；联调时可在 App 的“联调信息”中覆盖 |
| `VITE_LOGIN_PT` | 登录环境标识 |
| `VITE_INTRUCTION_URL` | 使用说明地址（前端展示） |
| `VITE_APP_DOWNLOAD_URL` | 应用下载地址（前端展示） |
| `VITE_CONSOLE_LOG_DEFAULT_ON` | DevTools Console 日志默认开关（`true/1/on/yes` 为开启） |
| `CMB_COWORK_TRACE_STORAGE_MODE` | Trace 本地存储模式：`encrypted`（默认）、`off`、`plaintext`（仅限隔离测试数据） |

## 安全建议

1. 默认保持沙箱模式开启，非必要不要切换到 `none`。
2. 对 `git push --force`、删除类命令、脚本下载执行类命令保持人工审批。
3. 工作区建议使用独立目录，避免将敏感目录直接暴露给 Agent。
4. 定时任务与远端机器人建议最小权限配置（模型、目录、连接器按需开通）。
5. 本地日志默认对身份证号、手机号、邮箱、银行卡和凭据字段脱敏，机制与边界见 [本地日志敏感信息脱敏](docs/log-redaction-security.md)。

## License

MIT，详见 [LICENSE](LICENSE)。
