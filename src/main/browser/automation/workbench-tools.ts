import { z } from "zod"
import { action, element, filename, pageTools, target } from "./page-tools"

/** The registry continues to publish the existing tool IDs, including to saved
 * tools and hooks. No executable, endpoint, generated catalog or tool discovery. */
export const workbenchProvider = "builtin:workbench"
export const workbenchName = "In-app-browser"

const paths = z.array(z.string().min(1)).optional().describe("Files in the current workspace")

// No arbitrary Node execution or direct screenshot tool in the workbench.
export const workbenchTools = [
  ...pageTools,
  action("browser_close", "Close the controlled browser view", {}),
  action("browser_resize", "Resize the browser viewport", {
    width: z.number().int().positive(),
    height: z.number().int().positive()
  }),
  action("browser_console_messages", "Read console messages at this level and above", {
    level: z.enum(["error", "warning", "info", "debug"]).default("info"),
    all: z.boolean().optional(),
    filename
  }),
  action("browser_handle_dialog", "Accept or dismiss a dialog", {
    accept: z.boolean(),
    promptText: z.string().optional()
  }),
  action("browser_emulate_media", "Emulate CSS media settings", {
    colorScheme: z.enum(["light", "dark"]).nullish(),
    reducedMotion: z.enum(["reduce", "no-preference"]).nullish(),
    forcedColors: z.enum(["active", "none"]).nullish(),
    contrast: z.enum(["more", "no-preference"]).nullish(),
    media: z.enum(["screen", "print"]).nullish()
  }),
  action("browser_file_upload", "Select files in the pending chooser. Omit paths to cancel.", {
    paths
  }),
  action("browser_drop", "Drop files or MIME data on the target", {
    element,
    target,
    paths,
    data: z.record(z.string(), z.string()).optional()
  }),
  action("browser_find", "Search the accessibility snapshot. Provide either text or regex.", {
    text: z.string().min(1).optional(),
    regex: z.string().min(1).optional(),
    maxResults: z.number().int().positive().optional(),
    filename
  }),
  action("browser_navigate", "Navigate to a URL", { url: z.string().min(1) }),
  action("browser_navigate_back", "Go back in page history", {}),
  action("browser_network_requests", "List requests with indexes for browser_network_request", {
    static: z.boolean().default(false),
    filter: z.string().optional(),
    all: z.boolean().optional(),
    filename
  }),
  action("browser_network_request", "Read details of a request by its one-based index", {
    index: z.number().int().positive(),
    part: z
      .enum(["request-headers", "request-body", "response-headers", "response-body"])
      .optional(),
    filename
  }),
  action("browser_snapshot", "Observe the current page. Use the returned refs for page actions.", {
    target: target.optional(),
    filename,
    depth: z.number().int().nonnegative().optional(),
    boxes: z.boolean().optional()
  }),
  action("browser_tabs", "List, create, close or select a tab by zero-based index", {
    action: z.enum(["list", "new", "close", "select"]),
    index: z.number().int().nonnegative().optional(),
    url: z.string().optional(),
    isolatedContext: z.string().optional().describe("Named isolated context for new tabs")
  })
]

export type WorkbenchAction = ReturnType<(typeof workbenchTools)[number]["parse"]>
