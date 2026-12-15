# Bot 模板市场 · 内网后端接口约定

本文供内网市场服务和 DevClaw App 联调使用。以下六个接口、请求和响应结构已按客户端 `codex/merge-uat-into-bot-beta` 的 `2b55bc0b1` 核对。

市场增加一种资源类型 `bot`。作者发布一个模板 ZIP，同事下载自己选中的版本，在自己的 App 创建一只新 Bot。后台负责资源的发布、权限、版本和下载。创建 Bot、安装技能和添加随包应用由 App 完成。模板发布和安装都无需选择项目，也不传项目、群或原 Bot 的实例 ID。

### 先定位两处已出现的错误

| 看到的错误 | 内网服务先检查什么 |
| --- | --- |
| 查询时报 `path: ["items", 0, "type"]`、`values: ["bot"]` | 取同一账号的 `GET /list/bot` 原始响应，核对第一项自身的 `type`。响应顶层和每一项都要输出小写字符串 `"bot"`。错误中的 `values` 表示客户端允许的值，实际返回值需查响应。检查查询过滤、历史数据及序列化字段映射；仅一条不合约就会使整份列表校验失败。 |
| 上传报 HTTP 400，提示清单的 `skills` 必须为非空字符串数组 | 检查 `POST /upload` 和 `PUT /bot/{name}` 的包校验器。ZIP 清单的 `skills` 接受技能对象数组和空数组；市场展示用的技能名字符串数组在校验通过后生成。见第 2 节。 |

## 1. 接口一览

服务根地址为 `{VITE_API_BASE_URL}/api/trajectories/marketplace`。六个接口均携带当前账号登录令牌的完整 `Authorization` 值。下表的路径均相对此前缀。名称放在 URL 中时按一个路径段编码。

| 操作 | 方法与路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| 首次发布 | `POST /upload` | 下述 multipart 表单，`resource_type=bot` | 200 或 201，发布回执 |
| 发布新版本 | `PUT /bot/{name}` | 同一表单，含新版本和完整 ZIP | 200，发布回执 |
| 列表 | `GET /list/bot` | 无请求体，无分页参数 | 200，`{"type":"bot","items":[...]}`，每个可见模板只列当前版本 |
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

当前 App 用已登录账号的 `Authorization` 发起请求，`category` 固定传 `Bot`，有账号标识时传 `user_id`。文件字段 `file` 的类型为 `application/zip`，文件名为 `{name}-{version}.zip`。请求中没有单独的 `skills` 字段。服务端从 ZIP 根目录读取 UTF-8 编码的 `bot-package.json`。表单 `name`、`version` 分别对应清单里的 `template.key`、`template.version`。

### 包内技能和目录摘要

| 字段位置 | Java 评审示例 | 用途 |
| --- | --- | --- |
| ZIP 内 `bot-package.json` 的 `skills` | `[{"key":"java-review","source":{"kind":"bundled","path":"skills/java-review"},"required":true}]` | 安装时定位技能文件或依赖。允许缺省或空数组，最多 128 项。 |
| 同一清单的 `bot.allowedSkillNames` | `["java-review"]` | 新 Bot 可使用的技能名。App 导出时写入本次选择，显式数组的名称集合须与 `skills[].key` 一致。 |
| 市场列表或详情的 `extra_json` 解析后的 `botTemplate.skills` | `["java-review"]` | 市场展示用。服务端在校验通过后从 `skills[].key` 提取名称，再将摘要序列化为 `extra_json` 字符串。 |

发布与更新共用同一个清单校验器。`skills[].source` 按 `kind` 识别来源：

| `kind` | 同一 `source` 对象内的其他字段 | 校验要点 |
| --- | --- | --- |
| `bundled` | `path` | 指向 `skills/` 下的一级目录，包中须有对应的 `SKILL.md`，并核对技能名。 |
| `plugin` | `pluginId` | 对应清单里的一项 `pluginDependencies[].id`。 |
| `market` | `id`、`name`、`version`、`sha256` | 锁定市场技能的具体版本和制品。 |
| `organization` | `skillId`、`versionId`、`sha256` | 前两项为正整数。 |

完整的字段类型、必填项、默认值和数组上限见 [bot-package.json 的 JSON Schema](examples/bot-templates/bot-package-v1.schema.json)，由 App 的 `manifestSchema` 按输入格式导出。JSON Schema 用于验证清单结构。文件存在性、路径、重复名称、依赖引用、例行任务时间和可选的根目录 `.mcp.json` 还需对照 [App 包校验实现](../src/main/bots/template-package.ts) 和 [MCP 地址校验](../src/main/bots/template-connections.ts)。保留上传的原始 ZIP，详情摘要单独生成。App 同时通过表单 `extra_json.botTemplate`（JSON 字符串中的对象）提供展示摘要。服务端可从清单的 `bot.color`、`bot.shape` 生成同名摘要字段并随列表返回。缺少头像字段时，App 按模板标识展示稳定的默认头像。

作者勾选的 MCP 随 ZIP 根目录的 `.mcp.json` 分发。可共享的远程地址写入插件通用的 `mcpServers`，每项只含 `url` 和可选的 `transport`。需要接收者补配置时，在同一文件的可选扩展 `x-devclaw-setup` 中记录应用名及提示类型。所有应用名均对应 `bot-package.json` 中的 `setup.connections[].kind`。例如：

```json
{
  "mcpServers": {
    "团队报表": { "url": "https://reports.example.test/mcp", "transport": "streamable-http" }
  },
  "x-devclaw-setup": {
    "团队报表": "credentials",
    "本地浏览器": "local-command",
    "个人工单": "service-url"
  }
}
```

`credentials` 必须对应一个可分享的远程地址。此提示表明发布者配置过请求头，仅提示接收者按需补充，模板不携带请求头或凭据。`local-command` 与 `service-url` 仅作配置提示，同名应用不能同时出现在 `mcpServers`。只有待配置应用时，`mcpServers` 为 `{}`。插件读取器照常读取 `mcpServers`。Bot 安装器按地址和传输方式复用或添加可共享服务，保留本机停用状态；手动项不创建连接、不执行命令，也不阻塞创建 Bot。


联调可直接使用仓库的 [Java 代码评审助手 ZIP](examples/bot-templates/java-reviewer-1.0.0.zip)。该样包含 1 个技能、1 项例行任务、2 份资料，原始文件为 3441 字节，SHA-256 为 `b82311fd760068cd14def5b65be942694e125389747735aa5aab3e163d75a790`。验收时同时覆盖零技能包、误传字符串数组、缺少随包技能文件，以及四种技能来源。无效输入应返回具体字段或缺失路径。

**版本规则**。服务端为模板分配稳定的字符串 `id`，后续版本复用它。成功发布新版本后，未带版本的请求返回新版本；指定版本始终对应当次上传的原始 ZIP。先识别重试：同一发布者、同一模板、同一版本和相同 ZIP 返回原回执，发布顺序保持不变。除此之外，用 POST 占用已有名称，或用 PUT 向同一版本写入不同 ZIP，均返回 409。并发发布也执行同一规则。已下架的旧请求重试不能使模板重新上架。

**写入规则**：先校验包和清单，再由服务端计算原始 ZIP 的 SHA-256 和字节数。包可读取、权限与版本记录均保存成功后才返回成功。复用现有文件设施；建议 Bot 包压缩后上限 32 MiB，解压后上限 50 MiB，最多 1,000 个条目。校验实际读取量，拒绝越界路径、逃逸链接和重复目标路径；检查清单时不执行包内脚本。

发布回执示例，摘要和大小对应第 2 节的样包。保留通用市场的 `type/name/message/s3_path` 字段，并返回可供 App 回读核验的标识。客户端下载统一走授权下载路由。

```json
{
  "type": "bot",
  "name": "java-reviewer",
  "message": "发布成功",
  "s3_path": "bot/java-reviewer/1.0.0.zip",
  "id": "bot-template-001",
  "user_id": "demo-author",
  "version": "1.0.0",
  "sha256": "b82311fd760068cd14def5b65be942694e125389747735aa5aab3e163d75a790",
  "bytes": 3441
}
```

## 3. 列表、详情与下载

### 列表成功响应

`GET /list/bot` 返回 HTTP 200 和 JSON 对象。无可见模板时，完整响应为 `{"type":"bot","items":[]}`。有一个模板时，下面是可直接用作联调基准的完整响应。大小和摘要对应第 2 节的样包。

```json
{
  "type": "bot",
  "items": [
    {
      "type": "bot",
      "id": "bot-template-001",
      "name": "java-reviewer",
      "version": "1.0.0",
      "user_id": "demo-author",
      "bytes": 3441,
      "sha256": "b82311fd760068cd14def5b65be942694e125389747735aa5aab3e163d75a790",
      "chinese_name": "Java 代码评审助手",
      "description": "检查 Java 代码并生成评审报告",
      "canDelete": false
    }
  ]
}
```

### 发布回执、列表项、详情共用的字段

| 字段 | App 接受的 JSON 值 |
| --- | --- |
| `type` | 必填，固定字符串 `"bot"`。上传表单的 `resource_type` 是另一个字段。后端从存储记录映射成对外响应时需输出 `type`。 |
| `id`、`user_id` | 必填，非空字符串。`id` 是跨版本稳定的模板标识；`user_id` 是作者账号。 |
| `name` | 必填，模板 key，匹配 `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$`。 |
| `version` | 必填，最长 64 个字符，格式为 `主.次.修订`，可带 `-rc.1` 之类的预发布后缀；三个数字段均不带前导零（单独的 0 合法）。 |
| `bytes` | 必填，JSON 整数，范围 1 至 33554432；取原始 ZIP 字节数。 |
| `sha256` | 必填，原始 ZIP 的 SHA-256，64 位小写十六进制字符串。 |
| `chinese_name`、`description` | 可省略，缺省为空字符串；提供时须为字符串。 |
| `canDelete` | 可省略。现有内网服务统一返回 `false`。App 忽略此字段，按当前登录账号与模板作者、市场管理员名单判断能否下架。 |

可选字段省略时直接省去该键，显式 `null` 会被拒绝。服务端可额外返回 `category`、`filename` 等展示元数据。`extra_json` 如提供则沿用市场的 JSON 字符串格式，例如 `{"botTemplate":{"schemaVersion":1,"skills":["java-review"],"routines":["每周评审汇总"]}}` 的序列化结果。

### 详情与下载

`GET /bot/java-reviewer?version=1.0.0` 直接返回上例中 `items[0]` 对象。发布回执也在 JSON 根层返回同样的必填字段。三个位置对同一版本的 `id/name/version/user_id/bytes/sha256` 应完全一致。省略版本时返回最新可见版本。指定版本不存在或模板已下架时返回 404。

用户点击「查看模板」时，App 先读取所选版本详情，再请求 `GET /download/bot/java-reviewer?version=1.0.0`。成功响应体直接返回原始 ZIP 字节，类型为 `application/zip`。App 在打开安装预览前核对字节数和摘要。发布新版本后，先前选中的版本仍按原版本下载。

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

模板作者可下架自己的模板，现有市场管理员可下架任意模板。App 主进程使用当前登录账号和市场管理员名单 `VITE_ADMIN_YST_IDS` 判断权限，识别六位工号及其带 `80` 前缀的 SAP 工号。用户确认下架时，App 会重新读取市场详情，核对作者、版本和文件摘要后才提交删除请求。

当前内网服务尚未对删除请求校验作者或管理员身份。要让直接调用 `DELETE /bot/{name}` 的请求也受同一规则约束，服务端需根据已认证的账号、已存储的作者及市场管理员名单独立鉴权。接口验收预期为未登录返回 401，无权下架返回 403。

目录按受众过滤，详情及各版本下载也应校验访问权限。受保护依赖的原文件分享权限沿用其来源规则。下架后所有版本退出目录且停止下载，已安装的本地 Bot 可继续使用。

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

先用出现问题的账号读取原始列表。以下命令使用 `MARKET_URL`（含公共前缀）和 `MARKET_AUTH`（完整 Authorization 值），本机需要 curl 和 jq。最后一条命令只输出异常行的位置及类型字段，空结果表示所有行的类型校验通过。空市场也应返回合法的顶层对象。

```sh
curl --fail-with-body -sS -H "Authorization: ${MARKET_AUTH}" "${MARKET_URL}/list/bot" -o bot-list.json
jq -e '(.type == "bot") and (.items | type == "array")' bot-list.json
jq '.items | to_entries[] | select(.value.type != "bot") | {index: .key, type: .value.type, resource_type: .value.resource_type}' bot-list.json
```

以下示例假设 `MARKET_URL` 已包含公共前缀，`MARKET_AUTH` 为内网登录链路提供的完整 Authorization 值，当前目录有导出的示例包。下载得到的 ZIP 执行 SHA-256 校验后应与详情中的 `sha256` 相同。

```sh
curl --fail-with-body -H "Authorization: ${MARKET_AUTH}" \
  -F resource_type=bot -F name=java-reviewer -F version=1.0.0 \
  -F 'chinese_name=Java 代码评审助手' -F 'description=生成代码评审报告' \
  -F 'category=Bot' -F 'file=@java-reviewer-1.0.0.zip;type=application/zip' \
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
| 受众外用户读目录、直接读详情或请求旧版 ZIP；无更新权限账号尝试更新 | 目录无该条目，直接访问被拒绝；伪造表单 `user_id` 不能越权 |
| 服务端统一返回 `canDelete: false`，分别用作者、管理员和其他用户打开 App 市场 | 作者可下架自己的模板，管理员可下架任意模板，其他用户看不到入口。App 主进程拒绝无权请求 |
| 服务端补齐删除鉴权后，普通用户直接请求下架他人的模板 | 服务端返回 403，模板仍可下载 |
| 作者下架自己的模板或市场管理员下架其他作者的模板后，B 再下载并打开之前已安装的 Bot | 下载返回 404，已安装 Bot 可用。同环境的普通 Skill、Plugin 仍可按原接口发布和下载 |

客户端对照：[通用市场路由、表单与响应](../src/renderer/src/api/market.ts) · [设计市场的认证请求与 ZIP 校验](../src/main/services/design/marketplace-transport.ts) · [市场源码读取权限](../src/shared/market-source-access.ts) · [组织技能版本下载](../src/renderer/src/api/org-skill-market.ts)
