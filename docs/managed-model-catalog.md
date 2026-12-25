# 内置模型配置

客户端根据所选环境的码豆网关配置生成内置目录。系统内置模型为码豆模型PRO 和闲时模型 Ultra。用户自定义模型通过本机的模型设置管理。

模型列表将用户保存的默认模型放在首位。未设置默认模型时，优先使用可用的码豆模型PRO。固定路由收到明确的模型引用后，模型缺失或缺少密钥时会提示模型不可用。

## 决策模型 `[内置]decision-model-flash`

在「编辑模型配置 → 决策模型」中可以测试连接、调整请求超时、启用或停用内置模型。它默认停用，与自定义决策模型共用一个启用名额。切换后从下一轮任务生效。请求超时默认为 5000 毫秒，最大可设为 10000 毫秒。自动复核使用所选模型的超时设置，最长等待 5000 毫秒。「恢复默认」只重置请求超时，保存后生效。

所有环境均使用同一套 UAT 决策服务，切换 `idleModelUseUat` 只影响对话模型。构建前按[环境变量加密说明](env-encryption-guide.md)在仓库 `.env` 中配置以下主进程变量，缺少地址或密钥时隐藏内置模型。

```dotenv
MAIN_VITE_DECISION_MODEL_UAT_BASE_URL=http://open-llm.uat.cmbchina.cn/llm/decision-model-flash/v1
MAIN_VITE_DECISION_MODEL_UAT_API_KEY=<决策服务独立密钥>
```

主进程在地址后追加 `/decisions`，采用 Bearer 鉴权。配置随应用构建发布。启用模型后，在「设置 → 通用」中分别开启需要的功能，参见[决策模型调用权限](decision-hooks-m2.md)。

## 码豆模型PRO 与闲时模型 Ultra（生产 / UAT）

在仓库 `.env` 中配置以下变量，沿用 `envcrypt` Git 过滤器加密保存的流程（见 [环境变量加密说明](env-encryption-guide.md)）：

```dotenv
MAIN_VITE_IDLE_MODEL_PROD_BASE_URL=<生产转发网关的完整 Base URL，不含 /chat/completions>
MAIN_VITE_IDLE_MODEL_PROD_API_KEY=<独立团队提供的生产网关凭据>
MAIN_VITE_IDLE_MODEL_UAT_BASE_URL=<UAT 网关地址，路径截至 /pattern/llm/v1>
MAIN_VITE_IDLE_MODEL_UAT_API_KEY=<独立团队提供的 UAT 网关凭据>
```

这四个变量由主进程读取。原有 `MAIN_VITE_IDLE_MODEL_BASE_URL` / `MAIN_VITE_IDLE_MODEL_API_KEY` 已迁移至对应的 UAT 变量。配置所选环境的地址后，客户端会加入 `builtin:idle-ultra` 和 `builtin:maodou-ultra`。

生产环境经网关转发时，Base URL 需包含网关要求的完整路由前缀；客户端在其后追加 `/chat/completions`。修改仓库 `.env` 后需重新构建应用。

两款模型使用同一个网关。生产 Base URL 为 `http://pmsgateway.paasoa.cmbchina.cn/devagent/pattern/llm/v1`，最终请求路径为 `/devagent/pattern/llm/v1/chat/completions`。

默认使用生产环境。在应用数据目录的 `settings.json`（默认 `~/.cmbcoworkagent/settings.json`；使用 `CMB_COWORK_AGENT_HOME` 时位于该目录）中合并以下配置，可切换到 UAT：

```json
{
  "idleModelUseUat": true
}
```

修改后重启应用生效。布尔值 `true` 将两款模型切换到 UAT，设为 `false` 或删除该字段即使用生产环境。各环境使用各自的地址和密钥，切换环境时沿用模型引用、用户参数和历史会话。

- 码豆模型PRO 发送 `pro` 请求，全天可用。闲时模型 Ultra 发送 `ultra` 请求，生产环境在北京时间 22:00 起至次日 07:00 前开放。UAT 全天可用，界面显示测试环境提示。
- 两款模型的显示名称和请求模式由系统管理，默认开启 High 思考。Pro 在生产和 UAT 的上下文窗口都默认 200,000 Tokens，可分别调整和保存。Ultra 在生产和 UAT 的上下文窗口均固定为 128,000 Tokens。
- 配置密钥和八位 SAP 工号后，可提前选择 Ultra。主进程在每次生产 Ultra 请求和重试前检查服务时段。到 07:00 时，已发出的请求可以完成。时段外，显式选择的 Ultra 会提示开放时间，自动路由和候补模型链会选择可用模型。
- 未设置默认模型时，优先使用可用的码豆模型PRO。已保存的 Pro 会话、默认模型和托管预约沿用已有引用。新选择的 Ultra 使用独立引用。
- 每次请求从当前登录用户信息读取 `sapId`。客户端校验去除首尾空白后的长度为八位，并将处理后的完整工号写入 `x-spaid`。缺少或长度不符时禁止调用，并提示完善用户信息。
- 网关凭据使用 `x-gateway-key`，会话使用 `x-session-id`，每次调用携带 `x-request-id`。客户端将 `x-session-id` 控制在 36 位以内，为网关的 40 位上限预留余量。不超过 36 位的 Thread ID 保持原值，超长 ID 对完整内容计算 SHA-256 并取前 36 位十六进制摘要。主对话与上下文压缩使用相同的会话标识。独立子会话使用自身 Thread ID 映射，无 Thread 的辅助调用使用模型实例生命周期内稳定的独立 UUID。映射仅用于网关请求头，内部 Thread ID 保持原值。
- 复用 OpenAI 聊天、SSE 与工具调用协议。界面始终显示配置名称，响应中的实际模型名仅用于诊断。
- 沿用现有重试等待策略，不读取 `retry_after_ms` 或 `Retry-After`；`434` 显示“码豆余额不足”，不进行自动重试或模型故障切换。保留其他网关错误的 `errorMsg` 和请求追踪 ID。
- `485/580` 的错误文案包含“任务上下文超过最大限度”时，优先进入现有上下文压缩恢复；`580` 不再先原样重复请求。恢复复用摘要生成、完整轮次裁剪及最近消息保留逻辑，摘要模型调用共享最多 4 次的预算，仍无法恢复时返回错误。不包含该文案的内部异常继续沿用原有错误处理。
- 此网关提供 OpenAI 接口，暂不用于要求 Anthropic 接口的 Claude Code 终端。
