// Run in a standalone process with npx tsx tests/mcp-connector-detail.spec.ts
import assert from "node:assert/strict"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MCPConnectorDetail } from "../src/renderer/src/components/customize/MCPConnectorDetail"
import type { McpConnectorConfig } from "../src/main/types"

// The root tsconfig used by standalone tsx compiles JSX with the classic runtime.
Object.assign(globalThis, { React })

function show(connector: McpConnectorConfig) {
  return renderToStaticMarkup(
    React.createElement(MCPConnectorDetail, {
      connector,
      onToggleEnabled: () => {},
      onToggleLazyLoad: () => {},
      onDelete: () => {},
      onEdit: () => {}
    })
  ).replace(/<[^>]+>/g, " ")
}

const local: McpConnectorConfig = {
  id: "example",
  name: "example",
  command: "node",
  enabled: true,
  createdAt: "",
  updatedAt: ""
}
const cold = show(local)
assert.match(cold, /默认 · 按需启动，连接保持到退出/)
assert.doesNotMatch(cold, /懒加载已关闭|勾选懒加载/)
assert.match(cold, /保留默认的按需启动即可/)
assert.match(show({ ...local, stdioReconnectSafe: true }), /默认 · 按需启动，空闲 10 分钟释放/)
assert.match(show({ ...local, stdioLifecycle: "idle-5m" }), /空闲 5 分钟释放/)

const auto = show({ ...local, stdioLifecycle: "auto", lazyLoad: true })
assert.match(auto, /自动启动（兼容原配置）/)
assert.match(auto, /懒加载已开启/)

for (const item of [
  { ...local, name: "in-app-browser" },
  { ...local, kind: "remote" as const, url: "https://example.test" }
]) {
  const text = show(item)
  assert.doesNotMatch(text, /默认 · 按需启动/)
  assert.match(text, /懒加载已关闭/)
}
console.log("PASS MCP connector detail for six lifecycle configurations")
