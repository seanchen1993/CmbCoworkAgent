import { describe, expect, it } from "vitest"
import { getToolLabel, IN_APP_BROWSER_TOOL_LABELS } from "./tool-labels"

it("labels attachment actions without exposing model arguments", () => {
  for (const [op, label] of [["structure", "查看附件结构"], ["table", "读取表格"],
    ["search", "检索附件"], ["tail", "读取附件末尾"], ["range", "读取附件"]]) {
    expect(getToolLabel("read_attachment_text", { args: { op, query: "private" }, showToolName: false }))
      .toBe(label)
  }
  expect(getToolLabel("run_file_program", { showToolName: false })).toBe("处理文件")
  expect(getToolLabel("view_attachment_image", { showToolName: false })).toBe("查看附件图片")
})

describe("in-app browser tool labels", () => {
  it("maps every Playwright MCP browser tool to a Chinese label", () => {
    expect(Object.keys(IN_APP_BROWSER_TOOL_LABELS)).toHaveLength(38)
    expect(IN_APP_BROWSER_TOOL_LABELS).toMatchObject({
      mcp__inAppBrowser__browser_click: "内置浏览器-点击",
      mcp__inAppBrowser__browser_navigate: "内置浏览器-导航",
      mcp__inAppBrowser__browser_take_screenshot: "内置浏览器-截图",
      mcp__inAppBrowser__browser_verify_value: "内置浏览器-验证元素值",
      mcp__inAppBrowser__browser_run_code_unsafe: "内置浏览器-运行 Playwright 代码（非安全模式）",
      mcp__inAppBrowser__browser_find: "内置浏览器-查找页面内容",
      mcp__inAppBrowser__browser_network_request: "内置浏览器-获取网络请求",
      mcp__inAppBrowser__browser_network_requests: "内置浏览器-列出网络请求"
    })
  })

  it("uses the browser label in expanded and compact displays", () => {
    const toolName = "mcp__inAppBrowser__browser_click"

    expect(getToolLabel(toolName)).toBe("内置浏览器-点击（mcp__inAppBrowser__browser_click）")
    expect(getToolLabel(toolName, { showToolName: false })).toBe("内置浏览器-点击")
  })

  it("localizes the unsafe Playwright execution tool", () => {
    const toolName = "mcp__inAppBrowser__browser_run_code_unsafe"

    expect(getToolLabel(toolName)).toBe(
      "内置浏览器-运行 Playwright 代码（非安全模式）（mcp__inAppBrowser__browser_run_code_unsafe）"
    )
    expect(getToolLabel(toolName, { showToolName: false })).toBe(
      "内置浏览器-运行 Playwright 代码（非安全模式）"
    )
  })

  it("localizes the page-content find tool", () => {
    const toolName = "mcp__inAppBrowser__browser_find"

    expect(getToolLabel(toolName)).toBe(
      "内置浏览器-查找页面内容（mcp__inAppBrowser__browser_find）"
    )
    expect(getToolLabel(toolName, { showToolName: false })).toBe("内置浏览器-查找页面内容")
  })

  it("localizes the network-request tool", () => {
    const toolName = "mcp__inAppBrowser__browser_network_request"

    expect(getToolLabel(toolName)).toBe(
      "内置浏览器-获取网络请求（mcp__inAppBrowser__browser_network_request）"
    )
    expect(getToolLabel(toolName, { showToolName: false })).toBe("内置浏览器-获取网络请求")

    const listToolName = "mcp__inAppBrowser__browser_network_requests"
    expect(getToolLabel(listToolName)).toBe(
      "内置浏览器-列出网络请求（mcp__inAppBrowser__browser_network_requests）"
    )
    expect(getToolLabel(listToolName, { showToolName: false })).toBe("内置浏览器-列出网络请求")
  })

  it("uses reusable-operation wording for recording tools", () => {
    expect(getToolLabel("inAppBrowser_enable_control", { showToolName: false })).toBe(
      "内置浏览器-开启 Agent 控制"
    )
    expect(getToolLabel("inAppBrowser_extract_iframes", { showToolName: false })).toBe(
      "内置浏览器-提取 iframe 内容"
    )
    expect(getToolLabel("inAppBrowser_read_wps_document", { showToolName: false })).toBe(
      "内置浏览器-读取 WPS 文档全文"
    )
    expect(getToolLabel("inAppBrowser_list_recordings", { showToolName: false })).toBe(
      "内置浏览器-检索可复用操作"
    )
    expect(getToolLabel("inAppBrowser_execute_recording", { showToolName: false })).toBe(
      "内置浏览器-执行可复用操作"
    )
  })
})
