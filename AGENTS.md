# 运营看板开发约定

## Elasticsearch 复合聚合分页

内网链路可能移除 JSON 对象中值为 `null` 的属性。评奖辅助曾在第 500 个桶缺少组别时将 `group: null` 放进下一页游标，ES 收到 6 个值和 7 个维度，返回 HTTP 400。开发模式的演示数据不会走这条路径。

- 新增或修改看板、评奖、Excel 导出的 ES 查询时，逐项确认可空维度。按字段做全量 `terms` 复合聚合可复用 `src/main/ipc/dashboard-composite.ts` 的 `collectDashboardCompositeBuckets`。项目分析流式处理沿用 `forEachRunAnalysisBucket`。
- 发送前确保 `composite.after` 与本次 `sources` 键名完全一致，每个值都非空值（允许真实空字符串）。只能用 ES 返回的 `after_key` 续页，按维度名取值。禁止回传含 null 的游标、删掉单个游标键、伪造占位符或用最后一个桶推算游标。
- 可空字段须保留缺失数据。遇到不安全的游标时，按 `exists` 和 `must_not exists` 拆成互斥查询，缺失分区移除对应维度，在本地还原空键。重查时丢弃该分区已收集的页面，保留权限、时间、测试项目过滤和子聚合。所有维度都缺失时仍需保留计数。
- 分片失败、超时、满页丢失游标、游标重复或必填维度缺失时整次统计失败，禁止展示或导出部分排名。

## 单测门禁

修改上述路径后运行 `npm run test:dashboard-es`。新查询需补充使用真实查询构造逻辑的回归测试，模拟网关丢弃请求及响应中的 null 属性，覆盖跨页缺失与多字段缺失，核对筛选范围、去重、总数及明细。参考 `src/main/ipc/dashboard-awards-pagination.test.ts`。

`npm run build` 在编译前执行同一门禁。门禁失败时修复实现和用例后再构建，禁止跳过测试或缩减统计范围。
