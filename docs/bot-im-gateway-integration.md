# Bot 接入 IM 网关：设计与实施清单

更新：2026-10-23。客户端继续在 `devclaw-bot-beta` 开发；网关代码位于 `LF39_devclaw_im_gateway_0821`，以本机现有 `e744c6d` 为起点。网关原有未提交的 Dockerfile、README.md、pom.xml 不属于本次修改。

## 2026-11-02：Bot 附件下行

- Bot 显式交付的 Word、Excel、PDF、图片等文件，可以作为招乎文件附件回到原私聊或原群；图片暂按文件附件发送。
- 复用 `bot_deliver_files` 和 `.bot-deliveries` 交付副本。只发送本轮真实交付的文件，不扫描工作区、不从回答中的路径推断附件；个人独立任务的附件单独回传，结果汇报不重复附送。
- 通过现有认证 WSS 协商 `bot-files-v1`，32 KiB 顺序分块，保持 64 KiB 帧限制。首版每文件最多 50 MiB、每次交付最多 8 个；每个连接最多一个上传，网关最多 32 个暂存，平台上传最多 2 个并发和 8 个排队；网关流式上传，文件确认最多等待 5 分钟，平台响应读取超时至少 60 秒。
- 网关校验在线身份、原绑定、接收字节数和 SHA-256；资源上传使用新 Bot 的凭据，再将平台返回的文件信息加密写入已有 outbox。客户端不能指定平台收件人、机器人身份或文件下载地址。
- 文件消息复用既有发送幂等、绑定撤销、双机器人隔离和未知状态处理。网关接收不等于平台已送达；丢失接收回执后按固定文件投递 ID 查询已保存记录，不重复发送。上传过程中断可重新传输，模型任务不重跑。
- 旧网关不协商此能力，文字回复仍可用；附件失败会提示在 App 查看，不能静默当作已发送。本地 SQLite 自动增加附件记录列，网关复用现有表，无新增 SQL 迁移。
- 本地验证覆盖私聊、群聊、独立任务、真实 WebSocket 分块传输、Java multipart 上传/文件消息请求、重试去重、文件改动、超限、撤销、身份隔离和旧协议兼容。平台 HTTP 为本地测试桩；内部 BEE 构建与真实招乎送达仍需内网验证。
- 本次只实现 Bot 发文件。用户从招乎群上传文件给 Bot、创建招乎在线文档不在此次范围。

## 目标与职责

新招乎机器人 CMBDevCaw Bot 的个人消息或群内 @，经现有 Java IM 网关送达本机 Bot；原 CMBDevClaw 保留项目/对话入口，两者共用网关与桌面连接。Bot 可自主直接回复或创建独立任务，后续修改、完成、继续与结果回传沿用已有闭环。

| 对象 | 保存位置与职责 |
| --- | --- |
| Bot、职责、模型/key、会话、任务、工作目录、记忆 | beta 客户端本地，保留现有 UI 与数据库 |
| IM 身份、Bot 绑定、接入授权及版本、路由 | 网关；只保存路由必需标识，不保存 Bot 模型配置和私人记忆 |
| 接收去重、排序、设备连接、执行租约、回传 outbox | 复用网关现有机制；结果未知不能自动重跑模型或重新发送非幂等消息 |
| 外部受众的执行与任务隔离 | 客户端 Host 再次校验绑定，沿用外部文字能力范围；不能借群消息取得桌面文件、私人记忆或其他群任务 |

旧 `services/bot-control` 中的任务中心、需求/设计模式、专家配置版本和成果审核表不迁入网关。复用其绑定授权、幂等和撤销思路，落到现有网关模块，避免并存两套任务事实源。

原服务仍完整保留在 `codex/devclaw-bot-integration:services/bot-control`，本机位置是 `/Users/heyirui/.codex/worktrees/devclaw-bot-integration/cmbCowork/services/bot-control`。本次检查了其中的 Bot/RuntimeNode 应用服务、IdentityPolicy 与运行授权协议；迁移的是渠道职责，未复制旧任务数据库或另起一套专家服务。

```mermaid
flowchart LR
  IM[招乎本人私聊 / 群内 @] --> GW[Java IM 网关\n可信回调、绑定、去重、租约]
  GW <-->|现有 WSS + bot-channel-v1| LOCAL[beta 本机 Bot Host\n模型、会话、任务、数据]
  LOCAL --> WORK[右侧独立任务\n修改、完成、继续]
  WORK --> LOCAL
  LOCAL --> OUT[网关 outbox]
  OUT --> IM
```

## 使用流程

1. 在 Bot 详情打开「招乎接入」，选择「本人私聊」或「招乎群聊 → 接入已有群」。点击「复制接入指令」，App 会复制一次性指令并进入确认页。复制失败时，可在确认页重新复制同一条指令。本人私聊已接入当前 Bot 时，返回设置可直接打开主对话。换到另一个 Bot 时请核对将被解除的原绑定，再点「换绑并复制指令」。生成过程中发现绑定目标已变化时，需先刷新确认。
2. 用本人账号把指令私发给 @CMBDevClaw Bot，或在目标群 @CMBDevClaw Bot 后发送。确认页自动更新接入状态，成功后可打开主对话或群对话。网关用已验证的 IM 回调与已登录桌面身份核对绑定人；不接受客户端填入的群 ID 作为已获授权的依据。
3. 私聊绑定后消息进入指定 Bot；群绑定后，只接收平台回调的群 @机器人消息。群内同一绑定共享一个受众会话，发送人保留可区分标识。
4. Bot 直接回复，或按模型判断调用现有任务工具。创建的任务出现在右侧；不同绑定的任务、消息和结果不能互相引用。
5. 回复回到原私聊/群。独立任务后续结果也经同一绑定回传。用户完成业务任务与模型本轮执行结束仍分别记录。
6. 桌面撤销绑定后，旧版本的排队执行及待发结果失效；重新绑定产生新受众，不复用撤销前任务上下文。

第一阶段每个外部会话/平台机器人只绑定一个本地 Bot，避免多个桌面重复回复。个人绑定先支持已验证桌面使用者本人；群绑定人需要从目标群发送匹配指令，绑定授予该群成员文字交办权限。更复杂的群管理员审批和跨用户 Bot 发布另行扩展。

**个人绑定仅作用于新 CMBDevCaw Bot**；未绑定/撤销后提示绑定，不进入原项目/对话路由。原 CMBDevClaw 始终保留项目/普通对话及卡片能力。beta 本地项目、普通对话、多 Bot 群、例行任务及其他入口保留。群绑定不会创建本地多 Bot 群。

## 协议与兼容

- 普通 beta IM 的 `REMOTE_EVENT`、项目/对话授权、审批卡片与 Markdown 回复保持原协议。
- 新增显式协商的 `bot-channel-v1` 能力与独立 Bot 事件。旧桌面不会把群消息误当成本人的普通 IM 命令，也不会收到无法理解的 Bot 事件。
- Bot 事件携带网关确认的 bindingId、绑定版本、botId、受众类型、发送人标识和原事件；桌面不能从正文选择执行身份。
- Bot 路由与原个人默认路由区分。原 `ensureDefaultRoute` 的停用逻辑和默认路由同步只作用于普通路由，不能停掉 Bot 群绑定。
- 回复仍使用原事件/会话、分段与幂等键。接收和平台实际送达分别记录；不能把“网关已接收”显示成“招乎已送达”。
- 绑定创建/查询/撤销复用已认证的桌面连接；绑定指令短时有效、单次消费，重试不能创建第二份绑定；操作只允许当前会话身份管理自己的绑定。
- 启用 Bot 接入必须配置可信 webhook 直连来源 IP。原网关联调阶段放行所有来源的策略不能用于 Bot 授权；Bot 启用但未配置来源时拒绝启动。反向代理还必须在入口限制真正的平台请求，不能把公共代理地址当作身份凭证。

### Bot 显式提醒招乎群成员

在已启用成员提醒的招乎群中，`bot_set_reply_mentions` 只设置本轮最终回复的提醒对象。它不接收正文或目标群 ID，也不直接发送消息或启动独立任务。工具回执中的 `configured` 表示已设置收件人，平台投递结果以发件箱为准。

- `mentionMemberRefs` 来自当前指令下 `bot_search_group_members` 查到的本群成员。`includeSender: true` 使用当前指令对应的招乎事件核实发信人。没有可核实的发信人时拒绝该选项。两者合并去重后最多 10 人。
- 用户补充真正进入执行时，清除上一条指令的选择和候选人，丢弃过期的查询结果。排队或被拒绝的补充不改变当前指令。任务的群绑定、授权版本和会话保持不变。
- 每次有权设置提醒的调用都会替换原选择。空数组清空选择，参数或成员核实失败也不沿用旧人选。独立任务会记住明确的空选择，避免成功结果重新提醒原发起人。未设置提醒的任务沿用自动提醒规则。
- App 在本地 `bot_tasks.im_reply_mentions_json` 暂存选择。只在最终答复或同一执行通过审核的成功结果中消费一次。首回复、关键更新、提问和错误通知不使用这份选择。存在待发提醒时，交办成功后保留生成正式回复的机会，已交办的任务继续执行。
- 同一任务和授权范围内，去重时核对正文和提醒对象。相同正文的手动分享尚未尝试发送时可以合并提醒。已开始投递的消息保持原样，缺少对应提醒时单独投递带 @ 的最终回复。
- 普通正文通过一条原生文字 @ 投递。平台会渲染被提醒成员。若正文开头有独立的、与已选姓名或昵称完全相符的 @ 标签，投递时省去重复标签。引用和正文中其他位置保持原样。
- Markdown 模式下，表格、代码块和列表等复杂正文由同一发送记录依次投递原生提醒与 Markdown 正文，正文沿用原有分段上限。首条被网关接收后，断线恢复和正文重试都不再 @。结果不确定时不自动补发。
- App 内多 Bot 群公开发言、私聊向其他群交办仍使用 `bot_send_message`。私聊向招乎群交办保留 `mentionMemberRefs` 和可选的 `mentionText`（最长 240 个 UTF-16 码元）。手动发群、普通回复、原任务自动提醒和升级前已排队的消息继续沿用现有协议。

## 一致性与故障处理

- 绑定与受众在创建后固定；变更目标先撤销再创建。绑定版本参与入站、执行和出站校验。
- 原平台消息去重在创建 Bot 任务前完成；本地事件再幂等入库，重连重投不得重复调用模型。
- 离线消息由网关持久排队；恢复连接后按会话顺序投递，客户端执行前取得租约。
- 租约丢失、设备切换、执行中崩溃的结果进入明确未知状态；不自动从头执行有副作用的任务。
- 撤销必须同时挡住新消息、未开始执行和未发送回传；在途外部请求无法撤回，保留真实送达状态。
- 不把 IM 群映射成 beta 本机多 Bot 群聊；前者是外部受众，后者是客户端原有协作功能。
- 已结束执行遇到迟到的租约撤销仍保留结果。Bot 平台发送超时、发送进程中断等不确定状态留在 `UNKNOWN`，不自动重发；原普通 IM 的重试策略不变。
- 桌面用户在已有外部任务中继续修改，授予的是本次本机发起的执行资格，仍沿用原外部受众和工具限制，不继承过期的远程事件租约。

## 分步实施与验收

- [x] S0：核对三套现有代码，冻结职责边界与迁入范围。
- [x] S1：网关 Bot 绑定、短时绑定指令、身份校验、撤销、数据库迁移及测试。
- [x] S2：Bot 事件协议、群路由、旧路由隔离、执行许可和群文本回传。
- [x] S3：beta 真实渠道适配，接入现有 Bot Host、任务工具与右侧列表；模拟渠道继续独立可用。
- [x] S4：beta Bot 菜单的真实绑定入口、连接状态、接入记录及撤销交互。
- [x] S5：临时 MySQL 5.7 + 真实 Java 网关 + beta WSS/Host 进程联调：本人/群绑定、拒绝其他人消费绑定码、去重、独立任务创建/修改/完成/继续、个人/群回传、双机器人独立回复及撤销不影响旧入口。
- [x] S6：旧 beta IM/Bot 回归、变更与部署说明。
- [ ] S7：内网 BEE 工程构建、环境配置、招乎真实个人/群测试及平台送达核对。

验收使用隔离数据库、测试身份与本地假平台，不读取用户模型 key、不修改用户现有绑定、不向真实群发消息。Java 原工程使用内部 parent/依赖；如本机无法解析，采用单独验证工程编译同一份生产源码，并明确区分本机结果与内部构建/招乎实测。

## 已验证与剩余边界

| 验证 | 结果与范围 |
| --- | --- |
| `npm run test:bot-integration:core` | 89 个文件、1,162 项通过；覆盖现有 Bot、任务、权限与共享数据路径。之后增加的两个状态回归另在下行运行。 |
| `npm run test:bot-im` | 10 项新适配/真实本地 WebSocket 测试及独立 Electron 对话框测试通过；包括去重、拒绝伪造、许可、断线、过期、撤销、迟到通知、发送未知。 |
| `npm run test:im-v1` | 19 个原 IM 测试脚本通过。 |
| `npm run typecheck`、隔离构建 | Node/web 类型检查与隔离 app 构建通过。 |
| `bots-local-work-app.spec.ts` | 隔离 Electron 真界面、假模型，委派、文件、任务修改/完成/继续通过。 |
| `bots-mock-channel-app.spec.ts` | 隔离 Electron 模拟渠道主流程、受众隔离及受限运行时通过。 |
| Java 公共依赖验证工程 | 29 项通过（含原 17 项），编译同一份生产业务源码；内部启动类和企业认证 Filter 不在本机替代验证范围内。详情与运行命令见网关 `BOT_IM_INTEGRATION.md`。 |
| Java/MySQL/客户端进程联调 | 实际 MySQL 5.7.24 执行 V2/V3/V4，真实 Java WSS/HTTP/调度与 beta Host/SQLite 互通；8 个事件 `COMPLETED`、15 条回传 `SENT`。两套虚拟凭据由假平台核对发送身份，并验证同一用户/相同消息 ID 的双入口并存。平台与模型为本地测试桩，不等于真实招乎或模型质量验收。 |

首期仅接个人文本和带 `groupOpenId` 的群 `at` 回调，不支持附件、语音、引用消息，也不把只有数字群 ID 的消息降级成私聊。群绑定证明绑定人在群里，不等于群管理员审批。绑定失败不会进入模型，会提示重新生成指令和核对登录账号；未绑定或撤销后只提示绑定。

仍沿用网关“一个身份一个在线桌面”的规则。Bot 定义不在设备间自动同步，另一台没有该 Bot 的设备不会接管执行。接入记录保存在本地，在“IM 接入”内查看；外部任务在右侧展示，外部消息不会混入本人私有主对话。

数据库/调度采用绑定每页 40 条、事件最多 16 个、续租并发最多 4 个、历史每页 40 条；续租过期检查与慢网络请求分开。无 ES 改动，也未声称生产吞吐或耗时结果。

## 部署与下一步

网关分支：`codex/bot-im-integration`。先在现有数据库依次执行 `V3__bot_channel_binding.sql`、`V4__bot_robot_reply_identity.sql`（V2 已有），再部署 Java，即使 Bot 开关关闭也必须先有新表/列。新机器人凭据申请前保持 `im.gateway.bot-channel.enabled=false`。开启时必须配置独立的 `im.gateway.bot-channel.robot.open-id/client-id/client-secret-ref` 与 `trusted-callback-ips`；同时升级 beta 客户端。原 Java 服务无需并行运行。

本机原工程的离线构建被未缓存的内部 `ZA21:bee-starter-parent:6.0.5` 阻断，不能将公共依赖验证当成内网构建成功。现有 `LocalCryptoService` 是 Base64 开发适配器；正式环境需要已有的内部 Crypto/Secret 实现、身份认证及平台回调网络边界，不能按本地假身份服务器部署。没有修改模型 key、用户现有绑定或向真实群发消息。

下一步在内网完成 S7，优先测试：两个机器人各自私聊、Bot 绑定/撤销不影响旧入口、群内绑定与不同成员交办、离线排队/重连、任务修改/完成/继续、撤销，以及平台实际送达。不确定发送应人工核对，不能为消除未知状态直接重放。

## 双机器人配置与路由

| 项目 | 原 CMBDevClaw | 新 CMBDevCaw Bot |
| --- | --- | --- |
| 功能 | 原项目/普通对话、审批与卡片 | Bot 文字交办及独立任务 |
| 回调 | `/api/v1/platform/zhaohu/callback` | `/api/v1/platform/zhaohu/bot/callback` |
| 身份 | 原 `zhaohu.message.robot-open-id` | `im.gateway.bot-channel.robot.open-id` |
| client-id | 原 `zhaohu.token.client-id` | `im.gateway.bot-channel.robot.client-id` |
| SecretPort 引用 | 原 `zhaohu.client-secret` | 默认 `zhaohu.bot.client-secret` |
| 未绑定 | 原有项目/对话流程 | 提示在 App 生成绑定指令 |

凭据只在服务端配置，不下发桌面，不进入 Git。平台 API 地址/超时可共用，令牌缓存与刷新锁按机器人独立。新 Bot 回调显式 toId 与端点不符时拒绝；缺失时只用该端点对应身份。Bot 消息 ID 按机器人隔离，旧消息去重键不变。

回复按绑定/会话持久化的机器人指纹选择身份；未绑定提示也持久化身份与个人/群目标。关闭、撤销、配置变化和失败重试不能转用旧机器人。之前同机器人试验的绑定不自动迁移，使用新身份重新绑定。

部署前须执行 V4，即使 Bot 开关关闭。具体环境变量、SecretPort 注入和回滚要求见网关仓库 `BOT_IM_INTEGRATION.md`。本次不更改用户现有配置，真实凭据和平台注册留待申请后完成。

## 企业通讯录查询和选人

主窗口可在用户主动搜索时调用 `window.api.userDirectory.search(keyword)`。接口返回 `{ users, hasMore, scope }`，其中 `scope` 标识当前账号和环境。每个用户包含 `openId`、`userName`、`employeeId`、`ystId`、`orgName` 和 `pathName`。保留编号的前导零，不用工号推算 OpenID。不要把查询记录或用户明细写入日志。

```tsx
import { useState } from "react"
import { UserPicker, type UserOption } from "@/components/user-directory/UserPicker"

function Participants() {
  const [people, setPeople] = useState<UserOption[]>([])
  return <UserPicker value={people} onChange={setPeople} label="参与人" max={20} />
}
```

- 传 `multiple={false}` 启用单选。可传 `candidates`、`excludeOpenIds`、`excludeSelf` 和 `excludeRobot`。组件按 OpenID 合并候选人和远程搜索结果。调用方应在切换账号、环境或业务对象时清空选择。
- 姓名、员工号或一号通至少输入两个字或数字，最多 80 个字符。组件等输入停顿 300 毫秒后查询。每个选人框同时只查询一个关键词，等待期间只保留最新输入。清空、切换到已选列表或关闭弹窗会取消待查关键词，旧响应不覆盖新结果。完整工号或一号通精确命中时只返回这些人员。通讯录最多返回 20 人，`hasMore` 为真时需缩小查询范围。
- 主进程从登录信息获取凭证，直接以 HTTP POST 请求 IM 网关的 `/basepermission/userMsgSearch`，仅传表单字段 `key`。生产基址 `MAIN_VITE_IM_DIRECTORY_HTTP_URL` 保留 `/devclawim` 前缀，ST 使用 `MAIN_VITE_IM_DIRECTORY_ST_HTTP_URL`。根据当前招乎环境选择预设地址，不向自定义域名发送登录信息。开发模式使用本地模拟通讯录，可用「陈晓」验证同名选择。
- 搜索框有内容时，按 Esc 清空搜索并保留已选人员。输入法选词期间，Esc 留给输入法处理。
- 搜索不要求 WebSocket 在线。每次 HTTP 查询超时为 10 秒，不会自动重试。旧网关或查询失败时保留已选人员，仍可从传入的候选人中选择，或先建群再邀请。提交建群需要连接招乎，主进程会复核账号和环境。同账号断线重连时保留建群上下文和已选成员。切换账号或环境后，请重新确认群成员及带入的内容。

## 从业务页面创建招乎协作群

在 Bot 详情中打开「招乎接入」→「招乎群聊」。默认「接入已有群」沿用绑定指令。「创建新群」始终显示，直接使用当前 Bot。两种方式共用对话带入设置。创建时可预览、编辑或关闭开场白，成功后可直接打开群聊。

项目页和产品页可调用独立的建群弹窗，复用同一套建群控件。调用方可省略候选人，由用户搜索通讯录，也可传入带真实招乎 OpenID 的候选人。一次选择一个服务 Bot，群主和平台机器人由网关补入。调用方不需要生成或发送绑定码。

```ts
import { openCreateZhaohuGroup } from "@/lib/create-zhaohu-group"

const result = await openCreateZhaohuGroup({
  source: { type: "product_mode", id: requirement.id },
  groupName: "【需求】" + requirement.title,
  suggestedBotId: currentBot.id,
  candidates: participants.map(person => ({
    openId: person.openId,
    name: person.userName,
    employeeId: person.employeeId,
    role: person.role,
    selected: person.isOwner
  })),
  defaultContextMode: "blank",
  businessContext: {
    title: requirement.title,
    description: requirement.description,
    links: [requirement.url]
  }
})
```

- 项目入口可传入 `source: { type: "harness_project", id: project.id }`。来源只用于界面提示，不授予项目访问权限，不改变负责 Bot 或项目主对话的群连接。
- 默认从空白开始。可选 `import` 或 `current`，用户确认后才生效。接入当前对话可能解除原招乎私聊连接。切换 Bot 后需重新选择带入的内容。
- 候选人通过 OpenID 去重，姓名、工号、角色用于展示及搜索。每次最多选 100 人。工号不能代替 OpenID。未选择成员时，默认只邀请本人和平台机器人。
- `businessContext` 可省略。用户勾选后，背景留在本地，作为群内提问的参考。链接仅支持 HTTP 或 HTTPS。材料不会自动发到群里，但 Bot 回答时可能引用。
- `openingMessage` 可传入自定义文本或 Markdown，最多 2800 个 UTF-16 码元。省略时预填默认开场白，传 `false` 默认不发。用户可更改预览内容或取消发送。默认文案使用 Bot 名和已确认的主题，不带入背景正文、链接或文件。群接入成功后通过消息接口发送，不调用模型。
- `result.status` 为 `connected` 时，`bindingId` 是网关绑定标识，`conversationId` 是本地会话标识。开场白投递未确认时仍返回已接入并附带提示。`pending` 表示群已创建但接入未确认，请使用已有群的接入流程。`failed` 和 `cancelled` 分别表示操作失败和用户取消。超时不重试，请先在招乎确认是否已建群。
- 需要网关协商 `bot-group-create-v1`。旧版仍可通过指令绑定已有招乎群。隔离联调请参阅网关仓库的 `BOT_IM_INTEGRATION.md`。

### 建群不可用时排查

- 在桌面控制台执行 `await window.api.bots.im.status()`。`connected` 代表连接已认证，`available` 代表 Bot 通道可用。建群另看 `groupCreation === true`。通道可用但未取得建群能力时，表单仍可填写，提交后显示原因并保留草稿，不预留绑定。
- 新版 App 在 HELLO 声明 `bot-group-create-diagnostics-v1`。网关可通过 WELCOME 返回 `groupCreationUnavailableReason`。常见原因包括缺少姓名 `GROUP_CREATOR_NAME_MISSING`、当前绑定与登录账号不符 `GROUP_CREATOR_IDENTITY_MISMATCH`、网关关闭建群 `BOT_GROUP_CREATE_DISABLED`。旧网关未提供建群能力且没有原因码，或返回未知原因时，App 使用 `GROUP_CREATE_NOT_NEGOTIATED`，仍可接入已有群。
- App 日志搜索 `[IM] Bot capabilities`，按同一 `sessionId` 对照网关的 `WSS Bot capabilities`。调整身份或网关配置后，需重新建立招乎连接才能重新协商，弹窗内刷新只读取当前连接状态。
