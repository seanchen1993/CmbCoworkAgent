# 设计转代码的会话能力

安装并启用普通插件 Skill，或在会话中使用本地 Skill。设计画布的「生成代码」可以选择图层或画板及编码会话，也可预填一个 Skill 和生成要求。快照附加后，在编码会话中确认并发送消息。已有编码会话可以在另一工作区，新增编码会话使用画布工作区。

编码 Agent 也可以从同一工作区主动发现已提交的矢量画板。画布编辑器可以关闭。读取优先使用请求指定的快照，其次使用当前会话可用的快照。需要发现新画板时，先列出会话和画板，再固定一个页面上的选择。

| 工具 | 输入及结果 |
| --- | --- |
| `design_list_snapshots` | 可选 `cursor`、`limit`。返回当前会话有效的 `SnapshotRef` 列表。 |
| `design_list_sessions` | 可选 `cursor`、`limit`。返回当前工作区的已提交画布会话。 |
| `design_list_artboards` | `sessionId`，可选 `pageId`、`cursor`、`limit`。返回 `revision` 以及画板的页面和节点 ID。 |
| `design_pin_snapshot` | `sessionId`、`pageId`、`expectedRevision`、`nodeIds`。固定同页已提交画板，返回快照引用。 |
| `design_get_context` | `snapshotId` 和 `section`。摘要提供来源、可选参考图和诊断。节点、组件、令牌和素材区段支持分页。 |
| `design_export_baseline` | `snapshotId`、`framework`、`styling`，可选 `nodeIds`、`tokenFormat`。返回入口、代码、资源、依赖和诊断。 |
| `design_read_asset` | `snapshotId`、`assetId`，可选 `offset`、`length`。返回 Base64 数据。沿 `nextOffset` 读取剩余字节。 |

工具响应使用 `{ ok: true, data }` 或 `{ ok: false, error: { code, message, retryable } }`。列表用 `nextCursor` 继续，查询维度保持一致。快照引用含 `snapshotId`、`expiresAt` 和 `source`，来源记录设计会话、修订、页面、根节点和 SHA-256。附加只授权指定快照。授权过期、撤销或工作区变更后，应重新列出可用快照。同工作区可以重新固定已确认的画板，跨工作区通过画布重新附加。

基线导出支持 React、Vue、HTML 以及 CSS、Tailwind，也可以选择 CSS、Tailwind 或 DTCG 令牌。基线文件内容可能引用需另行读取的素材。导出读取固定设计，项目修改和验证通过普通会话工具进行。

`plugin.json` 使用普通的 `name`、`version` 和 `skills` 字段。可在 `skills/<name>/SKILL.md` 中说明如何使用设计工具，在 Skill 的 `references/` 中提供项目约定和验证说明。

[工具实现](../src/main/agent/tools/design-capability-tools.ts) · [参数与数据结构](../src/shared/design-capability.ts)
