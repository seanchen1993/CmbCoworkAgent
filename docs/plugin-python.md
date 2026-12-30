# 插件如何选择 Python

在现有的 `plugin.json` 顶层增加 `python` 字段。沿用现有清单查找顺序，依次查找 `.codex-plugin/plugin.json`、`.claude-plugin/plugin.json` 和根目录的 `plugin.json`，只读第一份有效清单。

```json
{
  "name": "sales-report",
  "python": "builtin"
}
```

| 取值 | 启动方式 |
| --- | --- |
| `builtin` | 使用应用内置的 Python 和 B/C 依赖。校验失败时该插件命令无法启动，不会改用本机 Python。 |
| `system` | 按该入口原有的本机环境查找 Python，需用户自行安装解释器和依赖。 |
| 省略或其他值 | 沿用旧插件行为。 |

在技能中写 `python scripts/report.py` 时，先把工作目录切到该插件目录，也可以从工作区直接运行 `python "<插件目录>/scripts/report.py"`。建议一条命令只启动一个插件。普通工作区命令不会因为之前读过技能而切换解释器。程序内启动第二个脚本可用 `sys.executable`。

- 支持插件和插件技能的命令 Hook、看板适配器命令、插件 stdio MCP，以及会话中从插件目录运行或明确指向插件脚本的常用命令。Hook 仍沿用原工作目录，可使用入口提供的 `PLUGIN_ROOT` 定位脚本。
- 显式选择 `builtin` 或 `system` 后，插件 stdio MCP 以插件目录为工作目录，支持相对脚本路径及 `${PLUGIN_ROOT}`、`${CLAUDE_PLUGIN_ROOT}`。远端 MCP 和独立连接器不受影响。运行环境修复后，可重新启用插件或重启客户端使 MCP 重连。
- 使用 `python` 或 `python3`。内置模式提供 `CMB_PYTHON` 绝对路径。自行指定的绝对路径、`py` 启动器、虚拟环境、清空环境变量的子进程和复杂的嵌套 Shell 命令不保证使用内置解释器。
- 解释器选择仅作用于对应子进程，继续沿用入口审批和沙箱规则，不修改系统 PATH 或附件分析沙箱。Windows 下若内置 Python 在当前用户目录，相关脚本和包装命令沿用已有的受限用户令牌执行路径。多个进程可共享校验工作，脚本仍各自启动。频繁的小任务建议在一次脚本中处理。
