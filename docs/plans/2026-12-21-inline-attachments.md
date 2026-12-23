# 聊天内附件读取与验收矩阵

> 首轮正文、图数与恢复要求为当时的基线，新策略按[按问题读取方案](2026-12-23-attachment-on-demand.md)与[验收矩阵](2026-12-23-attachment-acceptance.md)判定。

## 可核实的产品行为

| 依据 | 借鉴的行为 | 本项目取舍 |
| --- | --- | --- |
| [Codex CLI 的文件选择](https://github.com/openai/codex/blob/91b3a93184059314bea35bf8d77c5ed6b514386b/codex-rs/tui/src/bottom_pane/chat_composer.rs#L2676-L2705)、[本地图片输入](https://github.com/openai/codex/blob/91b3a93184059314bea35bf8d77c5ed6b514386b/codex-rs/user-input/src/resolved_user_input.rs#L91-L104)、[查看图片工具](https://github.com/openai/codex/blob/91b3a93184059314bea35bf8d77c5ed6b514386b/codex-rs/core/src/tools/handlers/view_image.rs) | 有效附图和普通路径分别处理，模型还可以使用看图工具 | 保留独立图片直接发送，在同一聊天中提供读图工具。不能据此推断 Codex 桌面端处理 Word 内嵌图的内部策略 |
| [Claude Code 常见工作流](https://code.claude.com/docs/en/common-workflows#reference-files-and-directories) | 文件引用可直接带入适合上下文的内容，也可配置为交给文件工具读取 | 保留能直接发送的正文，超出直发范围时可查找和读末尾。没有照搬产品的字节或令牌阈值 |
| [DeepSeek Harness 附件包](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/attachment/attachment/README.md) | 普通文件留存并通过只读引用访问，规范化图片可直接投递，同一会话重启后可复用 | 保存已提交版本，按文件位置访问。附件工具不接收任意路径，复用 Bot 既有原件，普通会话沿用本机期限和清理入口 |

以上依据没有给出独立问答表单的必要性。去掉专用问答窗口、第二套模型请求、独立问答授权和新问答历史。保留已有记录的查看、清理功能。普通聊天的模型路由、流式输出、停止和历史记录保持统一。

## 本项目扩展及验收

| 场景 | 可观察的验收结果 | 回归入口 |
| --- | --- | --- |
| 普通聊天上传包含 14 张图的 DOCX，使用文字模型询问数量 | 无独立提问步骤。首个请求有可提取图片数 14，无图片数据、无读图工具 | Electron 合成文档及本地流式端点 |
| 长文档超出直发范围 | 首请求不含尾部标记。搜索工具返回匹配内容。删除外部文件并重启后在原聊天读末尾。删除本机原件后不再挂载读取工具 | Electron 的 SEARCH、TAIL、AFTER |
| 项目、功能、Bot 私聊 | 直接在输入框发图文文档，视觉模型按图号取一张，初始请求没有内嵌图数据，工具调用后才有图片 | Electron 的 IMAGE |
| Bot 群聊 | 成员按各自模型能力获取目录和工具，文字成员没有读图工具，普通群聊回复规则不变 | Electron 的 GROUP 及 Bot 权限测试 |
| 手工选段、选图、仅信息、非实时票据、其他身份 | 不以文件名推断权限。没有原件授权时沿用原直发。选择受限材料时禁止借续读工具接触其他范围 | controller、draft-selection、attachment-qa、attachment-delivery |
| 多份同名文档、并发、撤销 | 只索引请求位置的原件。每轮最多 8 次读取，共享读取预算。撤销或中止后不返回数据 | indexer、attachment-reader、inline-documents |
| 投递未确认、路由或会话变更 | 禁止在下一轮复用，不能因本轮删除或受限而回退到更早文档。已有问答记录不自动加入普通历史 | controller、history、Bot 任务测试 |
| 恢复与回退 | 旧问答记录可查看、删除。关闭桌面读取时仍保留原直发流程。不开启命令沙箱亦可使用 | 历史兼容测试及 Electron 沙箱关闭场景 |

用已经构建的开发版执行 `node tests/chat-attachment-e2e.spec.mjs --desktop-qa`。该命令沿用原参数名，测试使用临时目录、合成文件和本机回环服务。它验证真实客户端发送的请求和工具结果。模拟服务按脚本选择工具，不证明任一线上模型的实际工具选择、回答质量或受管环境隔离。
