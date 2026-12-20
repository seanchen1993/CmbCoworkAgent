# 在命令钩子中调用 Jev

宿主运行 `command` 钩子时，会把 `devclaw_hooks` 加入子进程的 `PYTHONPATH`。脚本可以按需获取代码差异，调用 Jev 评估多个问题，再按事件支持的方式输出结果。模块随应用发布，只依赖 Python 3 标准库。

## 示例：在回合结束时检查 Spring 事务

在工作区的 `.cmbdevclaw/hooks/transaction-stop.json` 中保存以下配置。命令相对于工作区根目录执行。若本机的 Python 3 命令为 `python3`，请相应修改命令。

```json
{
  "event": "Stop",
  "type": "command",
  "command": "python .cmbdevclaw/hooks/check_transaction.py",
  "timeoutMs": 10000
}
```

在同一目录保存 `check_transaction.py`。示例只检查 Java 文件。没有差异、读取失败或模型不可用时放行。违规概率达到 0.85 时要求智能体修订。

```python
import json
import sys

from devclaw_hooks import decide, get_changed_diff

event = json.load(sys.stdin)
files = [path for path in event.get("changed_files", []) if path.endswith(".java")]
if not files:
    sys.exit(0)

changes = get_changed_diff(files)
if not changes["ok"] or not changes["diff"]:
    sys.exit(0)

result = decide(
    state={"diff": changes["diff"]},
    questions={
        "transaction_kafka": {
            "type": "noul",
            "instructions": (
                "Spring @Transactional 事务方法内是否直接调用 Kafka 客户端发送消息？"
                "事务提交后通过事件监听器发送属于合规行为。忽略已删除的代码。"
            ),
        }
    },
)
if result["ok"] and result["answers"]["transaction_kafka"]["noul"] >= 0.85:
    print(json.dumps({
        "decision": "block",
        "reason": "请将 Kafka 消息发送移到事务提交后的事件监听器或回调中。"
    }))
```

插件使用分组格式的 `hooks.json` 时，脚本路径相对于插件目录。两种格式都可以用 `timeoutMs` 指定毫秒数。分组格式的 `timeout` 单位为秒，工作区单条配置的 `timeout` 单位为毫秒。

同步 Stop 钩子最多可以要求智能体修订两次。修订后即使没有修改文件，宿主也会重新检查。异步钩子的结果不会打回已结束的操作。

## 获取差异

标准输入中的 `changed_files` 是本轮已记录的工作区相对路径，按路径去重，没有记录时可以省略。宿主追踪成功的写入、编辑、上传以及能归因到本轮的前台 Shell 改动。后台命令和无法归因的改动可能缺失。标准输入不包含代码差异。

| Python 调用 | 读取范围 |
| --- | --- |
| `get_changed_diff()` | 当前钩子可见的全部变更文件 |
| `get_changed_diff(files)` | 传入的相对路径列表，必须是 `changed_files` 的子集 |
| `get_changed_diff([])` | 空差异，不执行 Git 命令 |

成功时返回 `ok`、`diff`、`truncated` 和 `skipped_files`。没有实际差异时，`diff` 为空字符串。二进制文件、无法读取或超出单文件处理上限的文件会列在 `skipped_files` 中。失败时返回 `ok: false` 和 `reason`，例如 `invalid_files`、`workspace_unavailable` 或 `diff_failed`。

- 函数读取调用时工作区相对 Git HEAD 的差异，包括已暂存和未暂存内容，每处变更保留前后各 12 行上下文。相同文件中用户先前的修改也可能出现。已提交或已还原的修改可能不再出现。
- 未跟踪文件和没有 HEAD 的工作区提供受限的文本片段。总预算为 8,000 个字符。发生裁剪时 `truncated` 为真，脚本可以分批读取。需要完整审查时，请同时检查裁剪标记和跳过列表。
- 获取差异只访问本地文件。脚本调用 `decide` 时，传入的内容才会发给配置的模型服务。仅提交判断所需的内容。

## 调用 Jev

`decide(state, questions, timeout_ms=None)` 接受非空文本或字典作为 `state`。一次可以提交 1 至 12 个命名问题。宿主保留问题名称，脚本可以针对每个问题设置不同的阈值和处理动作。

| 问题类型 | 输入 | 常用返回值 |
| --- | --- | --- |
| `noul` | `instructions` 描述是非问题，可用 `criteria` 定义真假含义 | `noul` 为肯定答案的概率 |
| `choice` | `instructions` 加上选项名称到描述的 `criteria` 字典 | `choice` 和 `confidence` |
| `score` | `instructions` 加上按评分顺序排列的 `criteria` 文本列表 | `score` 和 `confidence` |

成功时读取 `result["answers"][问题名称]`。失败时读取 `result["reason"]`。模型请求会返回 `latencyMs`。常见失败原因包括 `unconfigured`、`invalid_input`、`timeout`、`cancelled`、`network_error` 和 `bridge_unavailable`。本机通信仅在本次命令执行期间有效。

宿主沿用 Jev 的输入裁剪规则，状态文本及字段名合计最多约 12,000 个字符，并限制嵌套深度和节点数量。单次模型请求默认超时 1,500 毫秒，允许指定 200 至 10,000 毫秒。所有调用都受钩子的剩余执行时间限制。钩子自身超时后，脚本可能没有机会处理失败结果。

## 配置与智能体工具

在宿主配置 Jev 服务地址和密钥，可使用 `CMB_JEV_BASE_URL` 和 `CMB_JEV_API_KEY`。脚本不需要填写上游凭据。获取差异无需配置 Jev。

配置齐全时，智能体可以使用 `decision_check`，仍受工具白名单限制。它与 Python 的 `decide` 共用问题校验和模型调用逻辑，工具参数名为 `state`、`questions` 和可选的 `timeoutMs`，返回 JSON 字符串。

设置中的「异常检测模式」及 `CMB_JEV_MODE` 只控制宿主主动发起的异常检测。即使模式为 `off` 或 `shadow`，插件和智能体仍可主动调用 Jev。脚本自行决定是否阻断。宿主的 `[Decision]` 日志仅记录来源、输入规模、耗时及调用状态。脚本的标准输出和错误输出可能进入钩子日志，请勿打印源码或凭据。
