// 在 Pixso 网页里选中文字图层，把整个文件粘贴到浏览器控制台运行。
// 对照导出文件：node examples/pixso-text-truncation/inspect.js design.json "图层 ID"
/* global pixso, _FicAppObj */
;(async () => {
  function inspect(roots, id) {
    const pending = Array.from(roots).reverse()
    const fields = [
      "textAutoResize",
      "textTruncation",
      "maxLines",
      "textIsLineBreak",
      "width",
      "height",
      "fontSize",
      "lineHeight"
    ]
    let count = 0
    while (pending.length) {
      const node = pending.pop()
      if (node.type === "TEXT") {
        if (id && node.id !== id) continue
        const result = { id: node.id }
        for (const key of fields) {
          // 显式读 getter。JSON.stringify 会忽略值为 undefined 的属性。
          try {
            const value = node[key]
            result[key] = value === undefined ? "未提供" : value
          } catch {
            result[key] = "读取失败"
          }
        }
        console.log(JSON.stringify(result, null, 2))
        count++
        if (id) return
      } else {
        const children = node.children || node.nodes || []
        for (let i = children.length - 1; i >= 0; i--) pending.push(children[i])
      }
    }
    if (!count) console.log("找不到文字图层，请检查选区或图层 ID。")
  }

  if (typeof _FicAppObj !== "undefined" && _FicAppObj.runTestPlugin) {
    _FicAppObj.runTestPlugin(
      { editorType: ["pixso", "dev"] },
      `(${inspect.toString()})(pixso.currentPage.selection)`
    )
  } else if (typeof pixso !== "undefined") {
    inspect(pixso.currentPage.selection)
  } else if (typeof process !== "undefined" && process.versions?.node) {
    const [path, id] = process.argv.slice(2)
    if (!path) throw new Error("用法：node inspect.js design.json [图层 ID]")
    const { readFile } = await import("node:fs/promises")
    const json = JSON.parse(await readFile(path, "utf8"))
    const doc = json.document ?? json
    inspect(Array.isArray(json) ? json : (json.pages ?? doc.pages ?? [doc]), id)
  } else {
    console.log("请在支持 runTestPlugin 的 Pixso 设计页面运行。")
  }
})()
