# Bot 模板市场 · 内网后端接口约定

本文供内网市场服务和 DevClaw App 联调使用。客户端已按以下契约实现，服务端待接入。客户端开发基线为 `codex/merge-uat-into-bot-beta` 的 `5e36f62fc`。

市场增加一种资源类型 `bot`。作者发布一个模板 ZIP，同事下载自己选中的版本，在自己的 App 创建一只新 Bot。后台负责资源的发布、权限、版本和下载。创建 Bot、安装技能及连接接收者自己的账号由 App 完成。模板发布和安装都无需选择项目，也不传项目、群或原 Bot 的实例 ID。

## 1. 接口一览

沿用 Skill / Plugin 的前缀 `/api/trajectories/marketplace`。下表的路径均相对此前缀。名称放在 URL 中时按一个路径段编码。

| 操作 | 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| 首次发布 | `POST /upload` | 下述 multipart 表单，`resource_type=bot` | 200 或 201，发布回执 |
| 发布新版本 | `PUT /bot/{name}` | 同一表单，含新版本和完整 ZIP | 200，发布回执 |
| 列表 | `GET /list/bot` | 与现有 Plugin 列表相同 | 200，`{"type":"bot","items":[...]}`，每个可见模板只列当前版本 |
| 详情及发布后回读 | `GET /bot/{name}` | 可选查询参数 `version` | 200，单个条目，结构同列表项 |
| 下载 | `GET /download/bot/{name}` | 可选查询参数 `version` | 200，ZIP 字节流 |
| 下架 | `DELETE /bot/{name}` | 无请求体 | 200，`{"message":"已下架"}` |

发布、更新、列表、下载、下架沿用原市场路由形状。**Bot 新增的约定是单项详情、按指定版本读取，以及可核验的发布回执。** Skill / Plugin 原有请求与返回格式保持兼容。列表为空正常返回 200 和空数组。

桌面 App 打开市场的「Bots」页签或点击刷新时，由 Electron 主进程请求 `GET /list/bot`。主进程日志可按 `[BotsMarket]` 查请求路径和 HTTP 状态。分享窗口的「查看分享内容」在本机预览，点击「发布此版本」才上传。若上传成功而版本详情回读失败，请先核对目录和该版本详情。

## 2. 发布和更新

请求类型为 `multipart/form-data`，沿用市场现有字段。

| 字段 | Bot 一期约定 |
| --- | --- |
| `resource_type` | 必填，固定为 `bot`。 |
| `name` | 必填，稳定的市场标识，如 `java-reviewer`。按现有市场合法资源名校验。更新时须与路径一致。相同类型内唯一，展示名称可以重名。 |
| `chinese_name`、`description`、`category` | 展示名、用途、市场分类。App 发布时提交这三项。 |
| `version` | 必填，模板发布版本，如 `1.0.0`。与 ZIP 清单的 `template.version` 一致。 |
| `file` | 首发和发新版本均必填。ZIP 根包含 `bot-package.json`，一期 `schemaVersion=1`。 |
| `guidance`、`extra_json` | 可选。前者为用法，后者为 JSON **字符串**。受众配置沿用现有市场字段，如 `grayUserIds`、`grayOrgs`。 |
| `user_id`、`ip` | 可兼容旧表单。资源归属以服务端认证账号为准，这两个字段不授予发布、更新或下载权限。 |

**版本规则**。服务端为模板分配稳定的字符串 `id`，后续版本复用它。成功发布新版本后，未带版本的请求返回新版本；指定版本始终对应当次上传的原始 ZIP。先识别重试：同一发布者、同一模板、同一版本和相同 ZIP 返回原回执，发布顺序保持不变。除此之外，用 POST 占用已有名称，或用 PUT 向同一版本写入不同 ZIP，均返回 409。并发发布也执行同一规则。已下架的旧请求重试不能使模板重新上架。

**写入规则**：先校验包和清单，再由服务端计算原始 ZIP 的 SHA-256 和字节数。包可读取、权限与版本记录均保存成功后才返回成功。复用现有文件设施；建议 Bot 包压缩后上限 32 MiB，解压后上限 50 MiB，最多 1,000 个条目。校验实际读取量，拒绝越界路径、逃逸链接和重复目标路径；检查清单时不执行包内脚本。

发布回执示例，摘要和大小为示例值。保留通用市场的 `type/name/message/s3_path` 字段，并返回可供 App 回读核验的标识。客户端下载统一走授权下载路由。

```json
{
  "type": "bot",
  "name": "java-reviewer",
  "message": "发布成功",
  "s3_path": "bot/java-reviewer/1.0.0.zip",
  "id": "bot-template-001",
  "user_id": "demo-author",
  "version": "1.0.0",
  "sha256": "c13d94c158a4108f072589c82907e50c60ae8ae695b650d47daf10590a8f2528",
  "bytes": 18432
}
```

## 3. 列表、详情与下载

列表项和详情共用以下结构。既有市场页面按 `name/chinese_name/description/user_id` 等字段展示，Bot 页面用 `id/version/sha256/bytes` 锁定用户预览的制品。`canDelete` 按本次请求者计算。服务端从已校验的包清单生成 `extra_json` 的 `botTemplate` 部分，提供技能名称及随包例行任务名称。App 可直接展示“含 2 个技能、1 项例行任务”。省略 `routines` 或传空数组均表示零项。

```json
{
  "id": "bot-template-001",
  "type": "bot",
  "name": "java-reviewer",
  "chinese_name": "Java 代码评审助手",
  "description": "检查 Java 代码并生成评审报告",
  "category": "研发",
  "filename": "java-reviewer-1.0.0.zip",
  "version": "1.0.0",
  "sha256": "c13d94c158a4108f072589c82907e50c60ae8ae695b650d47daf10590a8f2528",
  "bytes": 18432,
  "user_id": "demo-author",
  "created_at": "2026-12-08T01:00:00Z",
  "updated_at": "2026-12-08T01:00:00Z",
  "canDelete": false,
  "extra_json": "{\"botTemplate\":{\"schemaVersion\":1,\"skills\":[\"java-review\",\"report-writer\"],\"routines\":[\"每周评审汇总\"]}}"
}
```

**实际调用顺序**：App 从列表打开详情，记下版本和摘要。用户点「创建 Bot」后，例如请求 `GET /download/bot/java-reviewer?version=1.0.0`，响应为 `Content-Type: application/zip`，推荐带 `Content-Length` 和 `Content-Disposition: attachment; filename="java-reviewer-1.0.0.zip"`。App 校验字节数和摘要后才安装。发布 v2 不会打断已预览 v1 的用户。指定版本不存在或模板已下架时返回 404，不回退到最新版。

## 4. 发布者选技能，接收者一次安装

- 发布弹窗列出作者这只 Bot 可用的技能。原 Bot 已显式绑定的技能默认勾选；原来设置为「全部可用」时，由作者挑出要随模板交付的技能；可以发布不含技能的模板。新模板的 `bot.allowedSkillNames` 写入选定的明确名单，零项写 `[]`，与包内技能及依赖引用逐项对应。这个选择只用于模板，作者原 Bot 保留自己的设置。
- 可分发的技能文件随 ZIP 打包。受保护的市场技能、组织技能或插件能力，使用**可授权下载的依赖引用**，保留来源、稳定标识、精确版本和可验证摘要；无法合法打包且没有可解析引用时，发布界面指出具体技能，请作者处理。组织技能沿用既有 `skillId/versionId` 下载方式。
- 接收者点击一次「创建 Bot」。App 逐项核对，精确匹配的已安装能力直接复用，缺少的随包技能装入新 Bot 的专属目录，外部依赖用接收者自己的权限取得。选择了两个技能，两个都可用才显示创建就绪。依赖不可取或同名版本冲突时，显示缺哪一项并允许继续配置。需要新增或启用全局插件时，在创建前一次说明影响。
- 市场后端保存和分发模板，既有依赖仍由各自服务授权下载。Bot 可见范围不会给接收者额外的 Skill / Plugin 下载权。App 只有在旧依赖接口实际返回的制品匹配指定版本和摘要时才复用它。

### 随模板分享例行任务

作者可以在发布时勾选由这只 Bot 自己执行的例行任务。ZIP 根清单 `bot-package.json` 的可选 `routines` 数组保存任务名称、要做的事和建议的执行时间。以下为清单片段，表示每周五 17:00 执行。

```json
{
  "routines": [
    {
      "key": "weekly-review-digest",
      "name": "每周评审汇总",
      "message": "汇总本 Bot 工作区里本周生成的代码评审报告，列出仍待处理的问题。",
      "frequency": "weekly",
      "weekday": 5,
      "runAtTime": "17:00"
    }
  ]
}
```

- `key` 在这份模板内唯一。频率和时间沿用 App 现有例行任务规则。每周或每天的时刻按接收者本地时区解释。一次性安排由接收者确认未来的执行时间后启用。
- 市场验证并分发任务定义，在目录和详情的 `extra_json.botTemplate.routines` 展示名称。任务正文留在 ZIP 中。后台无需增加任务创建、启用或调度接口。
- 安装时，App 在新 Bot 的「例行任务」里创建同名的**已暂停**安排。按同一次安装和配方 `key` 恢复，重启或重试只生成一份。接收者可修改时间再启用，执行结果默认回到自己的 Bot 对话。
- 作者已完成或正在跑的独立任务、聊天记录、执行进度和历史结果不随包分发。若某项安排依赖作者的旧任务、Feature、招乎群收件人或另一只 Bot，发布页说明具体原因。作者可以取消勾选，或改写成新 Bot 独立可做的安排。

## 5. 权限、下架与错误

接入内网现有登录态。列表先过滤受众；详情、最新版和历史版本下载都按当前账号重新校验。作者可以更新和下架自己的模板，现有市场管理员可以管理其他作者的模板。App 复用市场管理员配置 `VITE_ADMIN_YST_IDS`。服务端根据已认证的账号、已存储的作者及现有市场管理员权限生成 `canDelete`，处理 `DELETE /bot/{name}` 时重新校验。未登录返回 401，无权下架返回 403。直接使用详情或下载地址也须校验访问权限。受保护依赖的原文件分享权限沿用其来源规则。下架后所有版本退出目录且停止下载，已安装的本地 Bot 可继续使用。

失败返回相应 HTTP 状态和 JSON，沿用客户端可识别的 `detail` 文本；可用 `code` 区分冲突原因。例如：

```json
{"code":"VERSION_CONFLICT","detail":"1.0.0 已发布且文件内容不同，请使用新版本。"}
```

| HTTP | 典型情况 |
| --- | --- |
| 400 / 422 | 表单或清单无效、包版本与表单不符、包格式暂不支持 |
| 401 / 403 | 登录已失效，或当前账号没有操作权限；受众外资源亦可统一返回 404 以隐藏其存在 |
| 404 | 模板不存在、已下架或找不到指定版本 |
| 409 | 名称被占用、同版本内容冲突 |
| 413 | ZIP 超过大小或解压条目上限 |
| 5xx | 制品存储或服务异常，App 可用同一版本及相同文件重试 |

## 6. 内网联调验收

以下示例假设 `MARKET_URL` 已包含公共前缀，`MARKET_AUTH` 为内网登录链路提供的完整 Authorization 值，当前目录有导出的示例包。下载得到的 ZIP 执行 SHA-256 校验后应与详情中的 `sha256` 相同。

```sh
curl --fail-with-body -H "Authorization: ${MARKET_AUTH}" \
  -F resource_type=bot -F name=java-reviewer -F version=1.0.0 \
  -F 'chinese_name=Java 代码评审助手' -F 'description=生成代码评审报告' \
  -F 'category=研发' -F 'file=@java-reviewer-1.0.0.zip;type=application/zip' \
  "${MARKET_URL}/upload"

curl --fail-with-body -H "Authorization: ${MARKET_AUTH}" \
  "${MARKET_URL}/bot/java-reviewer?version=1.0.0"

curl --fail -H "Authorization: ${MARKET_AUTH}" -o received.zip \
  "${MARKET_URL}/download/bot/java-reviewer?version=1.0.0"
```

| 操作 | 预期 |
| --- | --- |
| 作者 A 发布含两个技能的 v1，收到回执后读取指定版本详情 | `id/version/sha256/bytes` 一致，详情能展示两个技能；发布和创建均不要求选项目 |
| A 用相同 ZIP 重发 v1，再换一个 ZIP 重发 v1 | 前者取回同一回执，后者 409，旧 ZIP 仍可下载 |
| 用户 B 预览 v1；A 发布 v2；B 按 v1 下载 | B 收到与 v1 详情匹配的字节；新开详情默认显示 v2 |
| B 创建 Bot，其中一个技能本机已满足 | 一次操作补齐另一个技能，新 Bot 可使用两项；再用没有受保护依赖权限的账号测试，App 显示缺项 |
| A 同时选了「每周评审汇总」，B 安装后重启并重试 | 市场详情列出该任务。B 的例行任务面板只出现一份，状态为已暂停。启用前零次运行，启用后按 B 的时间运行，结果回 B 的 Bot 对话 |
| 受众外用户读目录、直接读详情或请求旧版 ZIP；无更新权限账号尝试更新；非管理员尝试下架他人的模板 | 目录无该条目，直接访问被拒绝；伪造表单 `user_id` 不能越权 |
| 作者下架自己的模板或市场管理员下架其他作者的模板后，B 再下载并打开之前已安装的 Bot | 下载返回 404，已安装 Bot 可用。同环境的普通 Skill、Plugin 仍可按原接口发布和下载 |

客户端对照：[通用市场路由、表单与响应](../src/renderer/src/api/market.ts) · [设计市场的认证请求与 ZIP 校验](../src/main/services/design/marketplace-transport.ts) · [市场源码读取权限](../src/shared/market-source-access.ts) · [组织技能版本下载](../src/renderer/src/api/org-skill-market.ts)
