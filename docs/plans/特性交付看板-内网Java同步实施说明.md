# 特性交付看板内网 Java 同步实施说明

在现有内网 Java 同步任务中，复用 DAAS 接口 `PUBLIC_FEATURE_PROJECT_RELATION` 的请求和分页结果，将特性在各实施组的当前记录批量写入新索引 `devclaw_feature_impl_info`。

`devclaw_project_info` 保存项目事实，`devclaw_feature_impl_info` 保存实施记录。两者都写入 `receiveFeatureTime`，项目索引按项目取全部关联实施记录中最早的有效值，实施索引逐行保留原值。现有 `approvedDate` 继续按原有规则写入。`devclaw_feature_info` 继续服务旧版客户端。

## 1. 一条文档代表什么

一条文档代表**一个特性在一个实施组下的一条项目关联，或一条待立项记录**。文档 `_id` 由 `featureCode`、`featureDevGroupCode`、`prjCode` 三段用冒号连接。各编号去除首尾空白，保留大小写，按字符串处理。实施组名称使用 `featureDevGroupName`。

- 同一特性、同一实施组关联多个项目时，每个项目一条文档。例如 `P2612-0795:Z990880:T26DEMO01` 和 `P2612-0795:Z990880:T26DEMO02` 是两条文档，工作台和进度统计分别计数。
- 同一特性、同一实施组最多有一条有效的待立项记录。待立项的 `prjCode` 写为 `null`，ID 的第三段留空，例如 `P2612-0795:Z990880:`。同组本轮同时返回空编号行和有编号行时，两类记录都保留。
- 看板按实施组收到特性的时间筛选，项目编号为空的入选记录计入「待立项」。持续待立项的耗时从收到特性算到本次统计时间。接收时间为空的记录不进入看板所选周期。
- 有项目编号时，照原值保存。即使项目目前不在项目索引中，也保留这条特性实施记录，下游可以识别为「项目数据缺失」。

## 2. 字段与索引 mapping

| 写入字段 | 类型 | 来源和用途 |
|---|---|---|
| `featureCode` | keyword | DAAS 特性编号，必填 |
| `featureName` | keyword | DAAS 特性名称，用于明细展示 |
| `type` | keyword | DAAS 特性类型，用于筛选和汇总，保留「业务类」「技术类特性」等原值 |
| `approvedDate` | date | DAAS 特性审批通过时间，沿用原有取数和刷新规则，允许为空 |
| `receiveFeatureTime` | date | DAAS 当前实施关系行的接收时间，用于看板筛选和等待立项耗时，允许为空 |
| `featureExecuteTeam` | keyword | DAAS 特性执行团队 |
| `featureExecuteRoom` | keyword | DAAS 特性实施室 |
| `featureDevGroupCode` | keyword | DAAS 实施组编号，必填，用于文档 ID 和分组 |
| `featureDevGroupName` | keyword | DAAS 实施组名称，用于展示 |
| `prjCode` | keyword | DAAS 精益项目编号，用作文档 ID 的第三段。去除首尾空白，空值写为 `null` |
| `syncBatchNo` | keyword | 复用 Java 现有同步任务生成的批次号，标记本轮重写的记录 |
| `syncedAt` | date | Java 记录的本轮同步时间，用于核对数据时效 |

看板按 `prjCode` 从 `devclaw_project_info` 读取已有的项目名称、项目经理、所属室、立项日期、ST/UAT 发起及结束时间和首次上线日期。Java 在新索引中只保存上表字段。特性提出人、专题、计划、状态、分页序号等 DAAS 字段无需写入。

日期沿用现有项目和特性索引的格式。将 DAAS 的 `2026-12-02 09:01:00.0` 按 GMT+8 解析并保存为 `2026-12-02 09:01:00`，`syncedAt` 使用同一格式。看板的日期查询边界使用同样的 GMT+8 日期文本。

### 建立 `devclaw_feature_impl_info` 索引

将下面整段复制到 Kibana Dev Tools 执行。分片、副本和访问权限沿用内网工程约定。

```http
PUT /devclaw_feature_impl_info
{
  "mappings": {
    "dynamic": false,
    "properties": {
      "featureCode": { "type": "keyword" },
      "featureName": { "type": "keyword" },
      "type": { "type": "keyword" },
      "approvedDate": {
        "type": "date",
        "format": "yyyy-MM-dd HH:mm:ss||epoch_millis"
      },
      "receiveFeatureTime": {
        "type": "date",
        "format": "yyyy-MM-dd HH:mm:ss||epoch_millis"
      },
      "featureExecuteTeam": { "type": "keyword" },
      "featureExecuteRoom": { "type": "keyword" },
      "featureDevGroupCode": { "type": "keyword" },
      "featureDevGroupName": { "type": "keyword" },
      "prjCode": { "type": "keyword" },
      "syncBatchNo": { "type": "keyword" },
      "syncedAt": {
        "type": "date",
        "format": "yyyy-MM-dd HH:mm:ss||epoch_millis"
      }
    }
  }
}
```

建完后用下面的请求核对字段、类型和日期格式。若索引已存在，直接先执行这条查询，发现差异先报告。

```http
GET /devclaw_feature_impl_info/_mapping
```

### 写入样例

脱敏待立项文档示例，`_id` 为 `P2612-0795:Z990880:`：

```json
{
  "featureCode": "P2612-0795",
  "featureName": "示例特性",
  "type": "业务类",
  "approvedDate": "2026-12-02 09:30:00",
  "receiveFeatureTime": "2026-12-02 14:00:00",
  "featureExecuteTeam": "示例开发团队",
  "featureExecuteRoom": "示例开发室",
  "featureDevGroupCode": "Z990880",
  "featureDevGroupName": "示例实施组",
  "prjCode": null,
  "syncBatchNo": "example-batch-01",
  "syncedAt": "2026-12-03 09:00:00"
}
```

## 3. 在现有 Java 同步任务中的接入方式

### 调度和接口

首版接入写入 `devclaw_project_info` 的现有同步入口和定时任务。现有 DAAS 请求覆盖新索引所需范围时，直接复用完整分页结果。若现有请求覆盖不足，在同一任务内补齐新索引的取数范围，现有索引继续使用原请求条件。

新索引单独校验、删除、写入和记录结果。共用取数失败时沿用原任务的失败处理。新索引单独失败时，现有项目和特性同步继续按原有流程处理。

DAAS 的 `start` 和 `end` 按特性审批通过日期筛选，接口以分页形式返回所选范围内的全量当前实施记录，包括待立项记录。新索引每轮以北京时间固定近三个月的审批日期为刷新范围。**范围内以本轮 DAAS 全量结果为准，早于范围起点的记录保留。** 特性审批日期早于范围起点后，日常同步视为不再更新。

看板周期按接收时间筛选。核对接收周期覆盖时，应包含审批在刷新窗口外、接收在目标周期内的记录。历史回填按实际审批窗口补齐关系数据，清理范围与本轮 DAAS 完整取数的审批日期范围一致。对于需要回填的项目，使用项目的完整关联记录重算最早接收时间。

### 每轮处理步骤

1. 复用 `PUBLIC_FEATURE_PROJECT_RELATION` 的签名、分页、超时和重试逻辑。每页成功返回后，从**原始关系行**构建新索引文档，位置放在已有项目范围过滤和按 `featureCode` 归并之前，以保留待立项记录。将新索引的写入集合限定在本轮审批日期范围内。
2. 读取全部页后，用原始行数核对接口总数，再按三段 `_id` 校验跨页记录。相同 `_id` 且拟写入的业务字段完全一致时合为一条。相同 `_id` 对应不同业务值、特性编号或实施组编号缺失、非空审批日期无法解析时，记录异常。取数和校验全部通过后，才开始删除。
3. **先批量删除。** 对 `devclaw_feature_impl_info` 按 `approvedDate` 执行一次范围删除，起止边界与本轮 DAAS 查询范围一致。若当轮查询还限定了组织，删除也带相同组织条件。检查删除结果，确认任务完成且无失败后再进入写入。
4. **再批量写入新批次。** 复用现有 ES 客户端和 Bulk 写入方式，使用 `index` 操作和三段 `_id` 写入已校验的完整结果，统一标记本轮 `syncBatchNo` 和 `syncedAt`。检查每项 Bulk 结果，沿用现有规则重试失败项。同一轮写入重试沿用原来的 `_id` 和 `syncBatchNo`。
5. 单独记录新索引的取数范围、原始和去重后条数、删除条数、成功写入条数、批次号和失败原因。

### 覆盖结果与失败处理

删除以本轮审批日期范围限定。批次号标记本轮写入结果，便于排查。窗口内原先只有 `F01:G01:`，本轮 DAAS 返回 `F01:G01:P01` 和 `F01:G01:P02` 时，先删除窗口内的旧记录，再写入这两个项目文档。若 DAAS 本轮也返回有效的空编号记录，则该待立项文档随新批次一起写回。

| 失败阶段 | 处理 |
|---|---|
| 分页未读全或数据校验失败 | 本轮停止在取数和校验阶段，原索引数据继续可读。 |
| 删除失败或只删除了一部分 | 本轮停止在删除阶段，报告失败并按原日期范围重跑。 |
| 写入最终失败 | 报告新索引同步不完整，按原日期范围重跑。窗口数据在恢复前可能不完整。 |

删除生效到写入完成之间，看板可能暂时查到空窗口或部分结果。看板切换前，查询分页排序和工作台行标识都要包含特性编号、实施组编号和项目编号。项目编号为空的行也要保留在排序和分页结果中。

## 4. 定向验收

| 场景 | 预期结果 |
|---|---|
| 同一 `featureCode` 对应 `Z990880`、`Z990838` 两个组 | 写入两条文档，组名称取 `featureDevGroupName` |
| 同一特性、同一组的两个项目分布在不同页 | 全部页读完后写入两条项目文档 |
| 同一特性、同一组在不同页分别返回项目行和空编号行 | 保留项目文档和待立项文档 |
| 两个组都未立项，下一轮其中一组获得项目编号 | 刷新后立项组有项目文档，另一组仍有待立项文档 |
| 同一特性、同一组原有空编号记录，本轮返回两个项目 | 先删除窗口内旧记录，再写入两个项目文档。刷新后该组只剩两条项目文档 |
| 审批中且 `approvedDate` 为空 | 该记录不属于本轮刷新范围 |
| 同一特性分配给多组，接收时间不同 | 按实施记录分别写入，各组按自己的接收时间进入看板周期 |
| 审批和接收发生在不同月份 | 按 `receiveFeatureTime` 命中接收月份，`approvedDate` 仍保留原审批时间 |
| 上游出现相同组合 ID 的完全相同行或冲突行 | 相同行合并，冲突行记录差异并中止本轮新索引写入 |
| 项目编号在项目索引中查不到 | 特性实施文档仍保留项目编号 |
| 索引已有三个月以前的数据 | 本轮刷新范围外的历史文档全部保留 |
| 范围内一条旧项目关联本轮已不再返回 | 随窗口旧记录删除，新批次不再写回这条关联 |
| 分页失败、删除失败、Bulk 写入失败 | 分别验证不开始删除、不开始写入、报告写入不完整并可重跑 |
| 触发一次现有项目同步 | 同一调度执行现有同步和新索引刷新，日志可分别核对结果 |
| 仅新索引出现字段冲突或写入失败 | 记录新索引的失败原因，现有同步继续按原有流程处理 |
| 同一范围重复运行 | 刷新后文档数量与本轮 DAAS 去重结果一致，范围外数据保留 |
| 原有项目和特性文档链路 | 原有文档 ID、字段及项目关联结果与改动前一致 |

内网 Agent 交付时请附上实际 mapping、取数范围核对结果、原始行数、写入文档数、重复和冲突数、批次号，以及两条跨组文档的脱敏样例。若已执行建索引或回填，附上执行结果。

现有逻辑可参考 [内网 Java 数据同步与月度填报实施说明](2026-11-15-efficiency-intranet-java-extension.md) 中的「同步处理流程」。
