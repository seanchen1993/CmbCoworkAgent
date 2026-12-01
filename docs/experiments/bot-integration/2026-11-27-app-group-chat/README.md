# 在 App 里对招乎群说话与首次接群

2026-11-27，Asia/Shanghai。要验证的是：用户从 App 打开哪个群，就能在那个群里继续聊；首次接群只带入一项任务时，群里的 Bot 能继续工作，私聊里没有授权带入的内容仍留在私聊。上一版选择任务会同时带入聊天历史，这一点有实际对照。[上一轮桌面记录](../2026-11-27-group-task-workspaces/tasks-only.json)

## 桌面实测

用当前构建启动真实 Electron App，每次使用新测试账号数据目录。招乎网关和模型都由本机测试服务模拟。通过界面发送消息，检查网关发往哪个群、模型实际收到的历史，以及群里任务读写的实际文件。两个群由同一个 Bot 服务，均先不关联项目。审批步骤只批准了测试任务内的一次脚本执行。

| 场景 | 观察到的结果 |
| --- | --- |
| 在 App 向两个群问同一个问题 | 各自的群收到一次带「来自 App 的消息」的原文、一次本群的回答。App 内能看出哪些是「我 · App」的发言。 |
| 先在招乎一群说「本群的校验编号是青竹二号」，再回 App 分别追问 | 一群回答「青竹二号」，二群回答「本群还没有该编号」。私聊记录里没有这条群消息。 |
| 私聊事先约好周五三点在海棠会议室彩排，接群时只选两项任务 | 模型收到的两个群的提问都没有这条私聊约定。两群均表示群里还没定时间。单独勾选私聊工作空间也不会带入这条消息。 |
| 接群时另行勾选「带入之前的私聊记录」 | 只有勾选的群能答出时间和地点。之后新增的私聊原文没有进入任何一个群的模型请求。招乎群也没有逐条收到复制的旧消息。 |
| 在群里续办「排期脚本」 | 脚本在群副本的目录内读取草稿、写出结果，结果只回到原群。原任务、原文件和私聊例行均保留。未选任务的文件没有复制。 |
| 草稿与投递故障 | 单测覆盖同一条发送回执丢失后使用原请求标识重试、改发其他群和离线保护。界面测试覆盖输入法确认、换行、重复点击、草稿、解绑和执行详情中的输入框。 |

两轮最终实测各有 9 条在聊天阶段送达，含脚本续办共 11 条。计数包含 App 原话、Bot 回复及任务消息。不同阶段共用同一轮数据，不作为独立样本计数。两轮均无宿主错误。以下证据使用演示群名与演示资料。

- [只选任务的实测明细](tasks-only.json) · [同时带入历史的实测明细](with-history.json)
- [App 群内对话截图](app-group-chat.png) · [首次接群选择截图](task-selection.png)
- [构建、检查结果与源码指纹](verification.json)

## 接入及兼容性

新群默认空白。任务、历史、私聊工作空间可以分别选择。任务的专用目录和已交付附件随选中的任务一起复制。共用私聊工作空间的任务会说明哪些草稿需要另行勾选。工作空间开关默认关闭，放在「高级选项」。生成前可以看到选择摘要。复制指令后，只有招乎回执确认实际群名，页面才显示「打开群对话」。系统剪贴板写入失败时，仍可再次复制同一条指令。

此次发言和选择项复用已有的群接入、数据库投递记录和网关协议。已经生成的接入指令按生成时的选择处理。已接群可以继续从私聊 `@群` 交办。历史上共用主对话的群要先在现有接入设置切换为独立群聊，才能使用 App 群输入框。

## 验证过程与复现

App 1.6.1，macOS arm64，Electron 39.8.10，Node 22.23.5。开发分支 `codex/merge-uat-into-bot-beta`，基线 `ef91557e1961`，包含本次尚未提交的变更。构建时间及源码校验值见 verification.json。

1. 第一版桌面用例分别测了仅选任务、同时带入历史。两次均通过，各 4 条聊天投递、含续办共 6 条。随后增加「招乎群友发言 → App 跨入口追问」并检查另一群和私聊；变更后重新运行上述两种组合。[首次只选任务](initial-tasks-only.json) · [首次带入历史](initial-with-history.json)
2. 接入弹窗第一轮在本人私聊指令步骤超时。测试网关复用了已解绑群的标识，已改为每个新接入操作使用独立标识。第二轮在换绑时发现同一句回执有两个匹配节点。已在显示回执时卸载配置表单，第三轮和调整「已有接入」后的最终轮均通过。
3. 接入弹窗及群对话界面回归均通过，类型检查、Electron 构建通过。9 个相关单元测试文件共 331 项全部通过，3 个测试进程，耗时 49.09 秒。最终另在同一构建复测私聊 `@群`、同名 App 群与招乎群的选择、回执丢失重试及已有任务返回路径。

从仓库根目录运行。先构建，再将构建命令打印的目录赋给 `BOT_TEST_APP_OUT`。两次桌面脚本各生成独立实验目录。

```sh
npm run typecheck
node scripts/run-bot-integration-e2e.mjs --handoff --build-only
export BOT_TEST_APP_OUT='<上一步输出的构建目录>'
BOT_GROUP_HISTORY_CASE=tasks-only BOT_GROUP_WORKSPACE_CASE=files-only node tests/bots-im-group-fork-app.spec.cjs
node tests/bots-im-group-fork-app.spec.cjs
node --import tsx tests/bots-im-dialog-browser.spec.ts
node --import tsx tests/bots-im-conversation-browser.spec.ts
BOT_STYLE_REAL_IM=0 node --import tsx tests/bots-private-group-app.spec.ts
node_modules/.bin/vitest run --maxWorkers=3 src/main/bots/group-workspace-copy.test.ts src/main/bots/im-channel.test.ts src/main/bots/group-chat-copy.test.ts src/main/ipc/bot-files.test.ts src/main/ipc/bot-im-file-export.test.ts src/main/ipc/bots.test.ts src/main/bots/im-wire.test.ts src/main/bots/workspace.test.ts src/renderer/src/lib/bot-group-drafts.test.ts
```

本次验证覆盖桌面实现、实际任务目录和本地协议往返。未连接内网招乎、未调用生产模型，未用 Windows 客户端测量真实延迟或服务可用性。
