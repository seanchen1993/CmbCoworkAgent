export const BOT_TOOL_LABELS: Record<string, string> = {
  bot_list_groups: "查看可交办的 App 群聊",
  bot_search_group_members: "查找招乎群成员",
  bot_set_reply_mentions: "设置本轮回复的 @ 对象",
  bot_send_message: "发送群消息",
  bot_list_peers: "查看可协作的 Bot",
  bot_delegate: "交办给其他 Bot",
  bot_update_profile: "更新 Bot 资料",
  bot_create_teammate: "创建 Bot",
  bot_update_teammate: "修改同事资料",
  bot_schedule: "管理例行任务",
  bot_browser: "操作 Bot 浏览器",
  bot_request_browser_help: "请你操作浏览器",
  bot_deliver_files: "交付工作成果",
  bot_memory_search: "查找 Bot 记忆",
  bot_memory_list: "查看 Bot 记忆目录",
  bot_memory_get: "读取 Bot 记忆",
  bot_remember: "保存 Bot 记忆",
  bot_forget: "删除 Bot 记忆"
}

export const IN_APP_BROWSER_HELPER_TOOL_LABELS: Record<string, string> = {
  inAppBrowser_enable_control: "内置浏览器-开启 Agent 控制",
  inAppBrowser_extract_iframes: "内置浏览器-提取 iframe 内容",
  inAppBrowser_read_wps_document: "内置浏览器-读取 WPS 文档全文",
  inAppBrowser_list_recordings: "内置浏览器-检索可复用操作",
  inAppBrowser_execute_recording: "内置浏览器-执行可复用操作"
}

const COLLAPSED_TOOL_LABELS: Record<string, string> = {
  ...BOT_TOOL_LABELS,
  ...IN_APP_BROWSER_HELPER_TOOL_LABELS,
  read_file: "读取文件",
  read_attachment_text: "读取附件",
  view_attachment_image: "查看附件图片",
  run_file_program: "处理文件",
  view_image: "查看图片",
  write_file: "写入文件",
  edit_file: "编辑文件",
  execute: "执行命令",
  ls: "列出目录",
  glob: "查找文件",
  grep: "搜索内容",
  write_todos: "更新任务",
  task: "子任务执行",
  start_worker: "启动子代理",
  continue_worker: "继续子代理",
  read_worker_state: "等待子代理结果",
  cancel_worker: "取消子代理",
  git_push: "Git 推送",
  code_exec: "编程式工具调用",
  request_user_input: "请求用户输入",
  invoke_deferred_tool: "调用延迟加载的工具",
  inspect_tool: "查看工具定义",
  search_tool: "搜索工具",
  mcp__inAppBrowser__browser_close: "内置浏览器-关闭",
  mcp__inAppBrowser__browser_resize: "内置浏览器-调整窗口大小",
  mcp__inAppBrowser__browser_console_messages: "内置浏览器-获取控制台消息",
  mcp__inAppBrowser__browser_handle_dialog: "内置浏览器-处理对话框",
  mcp__inAppBrowser__browser_evaluate: "内置浏览器-执行 JavaScript",
  mcp__inAppBrowser__browser_file_upload: "内置浏览器-上传文件",
  mcp__inAppBrowser__browser_fill_form: "内置浏览器-填写表单",
  mcp__inAppBrowser__browser_find: "内置浏览器-查找页面内容",
  mcp__inAppBrowser__browser_install: "内置浏览器-安装浏览器",
  mcp__inAppBrowser__browser_press_key: "内置浏览器-按键",
  mcp__inAppBrowser__browser_press_sequentially: "内置浏览器-逐字输入",
  mcp__inAppBrowser__browser_type: "内置浏览器-输入文本",
  mcp__inAppBrowser__browser_mouse_move_xy: "内置浏览器-移动鼠标",
  mcp__inAppBrowser__browser_mouse_click_xy: "内置浏览器-坐标点击",
  mcp__inAppBrowser__browser_mouse_drag_xy: "内置浏览器-坐标拖拽",
  mcp__inAppBrowser__browser_navigate: "内置浏览器-导航",
  mcp__inAppBrowser__browser_navigate_back: "内置浏览器-返回上一页",
  mcp__inAppBrowser__browser_network_request: "内置浏览器-获取网络请求",
  mcp__inAppBrowser__browser_network_requests: "内置浏览器-列出网络请求",
  mcp__inAppBrowser__browser_open: "内置浏览器-打开网址",
  mcp__inAppBrowser__browser_pdf_save: "内置浏览器-保存为 PDF",
  mcp__inAppBrowser__browser_run_code: "内置浏览器-运行 Playwright 代码",
  mcp__inAppBrowser__browser_run_code_unsafe: "内置浏览器-运行 Playwright 代码（非安全模式）",
  mcp__inAppBrowser__browser_take_screenshot: "内置浏览器-截图",
  mcp__inAppBrowser__browser_snapshot: "内置浏览器-获取页面快照",
  mcp__inAppBrowser__browser_click: "内置浏览器-点击",
  mcp__inAppBrowser__browser_drag: "内置浏览器-拖拽",
  mcp__inAppBrowser__browser_hover: "内置浏览器-悬停",
  mcp__inAppBrowser__browser_select_option: "内置浏览器-选择选项",
  mcp__inAppBrowser__browser_generate_locator: "内置浏览器-生成元素定位器",
  mcp__inAppBrowser__browser_tabs: "内置浏览器-管理标签页",
  mcp__inAppBrowser__browser_start_tracing: "内置浏览器-开始追踪",
  mcp__inAppBrowser__browser_stop_tracing: "内置浏览器-停止追踪",
  mcp__inAppBrowser__browser_verify_element_visible: "内置浏览器-验证元素可见",
  mcp__inAppBrowser__browser_verify_text_visible: "内置浏览器-验证文本可见",
  mcp__inAppBrowser__browser_verify_list_visible: "内置浏览器-验证列表可见",
  mcp__inAppBrowser__browser_verify_value: "内置浏览器-验证元素值",
  mcp__inAppBrowser__browser_wait_for: "内置浏览器-等待页面状态"
}

export interface CollapsedToolCallLike {
  name: string
  args?: Record<string, unknown>
}

/** Exact text mounted in a completed tool card while its details are folded. */
export function getCollapsedToolCallSummary(toolCall: CollapsedToolCallLike): string {
  const label = Object.hasOwn(COLLAPSED_TOOL_LABELS, toolCall.name)
    ? COLLAPSED_TOOL_LABELS[toolCall.name]
    : toolCall.name
  const args = toolCall.args ?? {}
  if (toolCall.name === "run_file_program") {
    const title = typeof args.title === "string" ? args.title.trim() : ""
    return title && title !== label ? `${label} · ${title}` : label
  }
  let parameter = ""
  const rawPath = args.path ?? args.file_path
  if (toolCall.name === "task" && "taskParentId" in toolCall && typeof args.description === "string") {
    parameter = args.description.slice(0, 120)
  } else if (typeof rawPath === "string" && rawPath) {
    parameter = rawPath.split("/").pop() || rawPath
  } else if (typeof args.command === "string" && args.command) {
    parameter = args.command
  } else {
    const rawPattern = args.pattern ?? args.query
    if (typeof rawPattern === "string") parameter = rawPattern
  }
  return parameter ? `${label}: ${parameter}` : label
}
