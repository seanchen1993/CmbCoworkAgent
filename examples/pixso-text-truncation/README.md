# Pixso 文本截断对照

在「导入 Pixso 到新画布」里选择 [demo.json](./demo.json)。这是手写的导入样例，四个测试图层都保留同一段完整的 `characters`，原文中没有省略号。

| 文字图层 ID | 输入字段 | 预期显示 |
| --- | --- | --- |
| `sample-clip` | `textAutoResize: "NONE"` | 父框裁掉第二行及后续文字，行尾没有省略号 |
| `sample-truncate` | `textAutoResize: "TRUNCATE"` | 同样的父框和文字尺寸，第一行末尾显示 … |
| `sample-one` | 只设置 `maxLines: 1` | 第一行末尾显示 … |
| `sample-two` | `textTruncation: "ENDING"` 和 `maxLines: 2` | 第二行末尾显示 … |

## 核对真实导出

1. 在 Pixso 网页里直接选中有问题的文字图层，按[官方调试方法](https://pixso.net/developer/zh/plugin-api/guide/feedback.html)将 [inspect.js](./inspect.js) 全文粘贴到浏览器控制台运行。脚本只读选区，输出图层 ID、截断和尺寸信息，不输出正文。可在切换「文本截断」前后分别运行一次，观察哪个字段发生变化。
2. 用原来的导出工具导出同一状态的设计。若得到 ZIP，先解压取出节点树 JSON。在项目根目录执行下面的命令，把路径和 ID 换成实际值。

   ```sh
   node examples/pixso-text-truncation/inspect.js design.json "2:123"
   ```

3. 比较同一 ID 的输出。若 Pixso 中为 `TRUNCATE`，而 JSON 里变为 `NONE` 或缺失，且没有其他等效的截断设置，就应先检查导出逻辑。若字段一致，再核对文字宽高、字体、行高和父框裁剪。两边都显示「未提供」只能说明没有读到该字段。

[Pixso TextNode 文档](https://pixso.net/developer/zh/plugin-api/node/TextNode.html)列出了 `textAutoResize: "TRUNCATE"`。当前[导入器](../../apps/design-canvas/src/pixso-scene-engine.ts)还兼容 `textTruncation` 和 `maxLines`。只有在 `textTruncation` 缺失时，正整数 `maxLines` 才能单独开启截断。脚本额外打印[预览接口](https://pixso.net/developer/zh/other-api/preview-api.html)中的 `textIsLineBreak` 供排查，当前导入器未读取这个字段。

## 单个文字图层的最小导出示例

在 Pixso 插件主脚本里运行下面的代码，把控制台输出的数组保存为 JSON 即可导入。示例只用于检查单一样式的文字，省略了父级布局和富文本样式。

```js
const node = pixso.currentPage.selection[0]
if (node?.type !== "TEXT") throw new Error("请先选中文字图层")
const layer = {
  id: node.id, type: "TEXT", characters: node.characters,
  width: node.width, height: node.height,
  fontName: node.fontName, fontSize: node.fontSize, lineHeight: node.lineHeight,
  textAutoResize: node.textAutoResize,
  fills: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }]
}
// 仅在当前接口提供这些兼容字段时保留，避免补上错误的默认值。
if (node.textTruncation != null) layer.textTruncation = node.textTruncation
if (node.maxLines != null) layer.maxLines = node.maxLines
console.log(JSON.stringify([layer], null, 2))
```
