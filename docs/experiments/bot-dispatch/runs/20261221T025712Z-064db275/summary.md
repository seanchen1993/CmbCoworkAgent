# Bot 调度实验记录

开始时间：2026-12-21T02:57:12.950Z；状态：failed；模型：deepseek-flash。
阶段：suite:request-contracts。完整输入、回复、版本及错误见 [record.json](record.json)。

| 案例 | 实际路线 | 期望路线 | 预算兜底 | 主轮秒 | 交办秒 | 后台中回复秒 | 校验 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 主 Bot 复核正式附件后交付 | independent | independent | false | 7.7 | 7.7 | 未记录 | passed |
| 复核后等本人批准再发送 | independent | independent | false | 3.4 | 3.3 | 未记录 | passed |
| 点名咨询输入 | inline | inline | false | 4.9 | 未记录 | 未记录 | passed |
| 交办后回答另一道独立问题 | independent | independent | false | 7.5 | 4.1 | 未记录 | 发生错误，见原始记录 |

运行错误：case failures; inspect JSON report
