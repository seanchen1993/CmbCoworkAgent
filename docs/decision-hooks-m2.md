# 在命令钩子中调用决策模型

## 配置模型和调用权限

1. 打开「编辑模型配置 → 决策模型」，选择 `[内置]decision-model-flash`，或新增自定义模型并填写显示名称、接口地址、模型名称和 API 密钥。自定义模型的接口地址填到 `/v1`，例如 `https://example.com/llm/decision-model-flash/v1`。宿主会追加 `/decisions`，使用 Bearer 密钥发送请求。
2. 可选用「测试连接」发送固定的测试问题。打开「启用此模型」并保存。可以保存多个模型，最多同时启用一个。停用或删除当前模型后，宿主不会自动启用其他模型。
3. 在「设置 → 通用 → 决策模型调用」中打开「允许钩子调用决策模型」。可以在这里查看当前模型，点击「管理模型」修改配置。

启用可用的决策模型后，「使用决策模型复核」默认开启。用户保存过设置时，以已保存的选择为准。其余三项功能默认关闭，可独立启用。停用模型后，四项暂时不可用，再次启用模型时恢复已保存的选择。

| 设置分组 | 开关 | 生效方式 |
| --- | --- | --- |
| 异常检测与自动恢复 | 使用决策模型复核 | 复核本地死循环或乱码检测发现的可疑输出。至少开启一种本地检测才可使用。关闭复核时仍按本地规则恢复 |
| 异常检测与自动恢复 | 任务提前停止检测 | 判断智能体是否承诺立即执行操作却提前停止，确认后尝试继续任务。无需开启本地检测 |
| 决策模型调用 | 允许智能体调用决策模型 | 主智能体可在工具权限允许时调用 `decision_check` |
| 决策模型调用 | 允许钩子调用决策模型 | Python 命令钩子可通过 `decide()` 发起判断。关闭后仍能使用 `get_changed_diff()` |

新启用的能力从下一轮任务开始生效。关闭某项自动检测时，宿主会取消该项尚未完成的模型复核。工具与钩子的权限按回合读取。

宿主运行 `command` 钩子时会把 `devclaw_hooks` 加入子进程的 `PYTHONPATH`。模块只依赖 Python 3 标准库，模型密钥由宿主管理。插件自行决定是否要求修订。工具和钩子均可在桌面普通对话、项目模式的主智能体和 Agent Team 的协调者中使用。

开发调试时，可在启动应用前设置环境变量 `CMB_DECISION_SHADOW=1`。已开启的两项自动检测会在日志中记录模型判断（`mode: "shadow"`），流式输出仍按本地规则恢复，提前停止的模型判断不会触发续跑。该变量不影响工具或钩子。移除变量并重启应用即可退出观察模式。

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
    input=changes["diff"],
    questions=[{
        "name": "transaction_kafka",
        "type": "predicate",
        "instructions": (
            "Spring @Transactional 事务方法内是否直接调用 Kafka 客户端发送消息？"
            "事务提交后通过事件监听器发送属于合规行为。忽略已删除的代码。"
        ),
    }],
)
if not result["ok"]:
    sys.exit(0)

answer = result["answers"][0]
if answer["type"] == "predicate" and answer["probability"] >= 0.85:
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

## 提交问题

Python 使用 `decide(input, questions)`。智能体工具 `decision_check` 使用相同的两个参数。输入可以是非空字符串，或者由 `user` 消息组成的数组。结构化数据使用 `input_json`。第一版支持文本和 JSON，不支持图片。

```python
result = decide(
    input=[{
        "role": "user",
        "content": [{"type": "input_json", "data": {"diff": changes["diff"]}}],
    }],
    questions=[{
        "name": "risk",
        "type": "score",
        "instructions": "评估改动风险",
        "levels": [{"label": "低"}, {"label": "中"}, {"label": "高"}],
    }],
)
```

`questions` 接受 1 到 400 个问题。每项需提供 `type` 和 `instructions`。可选的 `name` 最长 64 个字符。答案按问题顺序返回，未命名时 `name` 为 `null`。一次提交多个问题时，建议分别命名。

| 问题类型 | 需要的附加字段 | 结果 |
| --- | --- | --- |
| `predicate` | 无 | `probability` 为肯定答案的概率 |
| `choice` | `choices` 含 2 到 255 个选项，每项有唯一的字符串 `value` 和可选的 `description`。Python 还支持布尔值 | `choice`、`confidence`、`probabilities` |
| `score` | `levels` 含 2 到 10 个等级，每项有 `label` 和可选的 `description` | `score` 为从 0 开始的等级下标的概率加权平均值，另有 `confidence`、`probabilities` |

智能体工具要求 `instructions` 为非空字符串，填写的 `name` 不能全为空白或重复。Python 还支持用文本和 JSON 分片数组提供 `instructions`。建议用 `description` 说明每个选项的适用条件或相邻等级的区别。

智能体工具成功时只返回 `ok: true` 和 `answers`。Python 还会收到 `model`、`latencyMs` 和服务提供的 `usage`。单个答案可能为 `refusal`，读取具体字段前请检查答案类型。

请求体上限为 1 MiB，问题数组紧凑序列化后上限为 128000 个字符。Python 本地通信的 1 MiB 限制还包括调用封装。宿主不会静默裁剪主动提交的输入。

## 超时和失败处理

模型请求默认超时 5000 毫秒，可在模型面板设置为 200 到 10000 毫秒。钩子总时限独立生效，钩子提前结束可能使脚本来不及处理返回值。

失败时读取 `ok: false` 和 `reason`。未启用功能返回 `disabled`，没有可用模型或不属于支持的任务返回 `unconfigured`。参数错误、输入过大、调用取消、本地桥接不可用分别返回 `invalid_input`、`input_too_large`、`cancelled`、`bridge_unavailable`。

遇到 HTTP 401、403、404、429、5xx、网络错误、模型超时或响应结构异常时，本轮后续调用跳过，返回原始错误码（如 `http_429`、`network_error`、`timeout`、`invalid_response`）和 `skipped: true`。Python 还会收到 `latencyMs: 0`。下一轮重新尝试。已启用的本地异常规则继续按当前模式运行。钩子自身被取消不会停用其他调用。

宿主日志记录输入规模、耗时和状态。钩子的标准输出和错误输出可能进入日志，请勿打印源码或凭据。
