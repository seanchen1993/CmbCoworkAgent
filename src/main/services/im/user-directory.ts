import { z } from "zod"
import {
  DIRECTORY_PAGE_SIZE, DIRECTORY_TIMEOUT_MS, USER_DIRECTORY_PATH, validDirectoryKey,
  type DirectoryPage, type DirectoryUser
} from "../../../shared/user-directory"
import { GROUP_OPEN_ID } from "../../../shared/bots/im-create-group"

export interface DirectoryContext {
  url: string
  token: string
  scope: string
}

/** Select a trusted HTTP deployment. A custom socket URL is never an HTTP destination. */
export function directoryEndpoint(
  socket: string | null,
  production: string | undefined,
  staging: string | undefined
): string | undefined {
  try {
    const target = socket ? new URL(socket) : null
    if (target && target.protocol !== "wss:") return
    for (const base of [production, staging]) {
      if (!base) continue
      const url = new URL(base)
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) continue
      if (target ? url.hostname !== target.hostname : base !== production) continue
      url.pathname = url.pathname.replace(/\/+$/, "") + USER_DIRECTORY_PATH
      return url.href
    }
  } catch {
    // A missing or invalid configuration must not silently send ST data to production.
  }
  return undefined
}

const field = (max: number) => z.string().trim().max(max).refine(s => !/\p{Cc}/u.test(s))
const user = z.object({
  openId: z.string().trim().regex(GROUP_OPEN_ID),
  userName: field(100).refine(s => !!s),
  employeeId: field(64).default(""),
  ystId: field(64).default(""),
  orgName: field(256).default(""),
  pathName: field(1024).default(""),
  isSelf: z.boolean().optional(),
  isRobot: z.boolean().optional()
})
const responseSchema = z.object({
  success: z.literal(true),
  code: z.literal("success"),
  data: z.array(user).max(DIRECTORY_PAGE_SIZE),
  hasMore: z.boolean().default(false)
})
const failure = "暂时无法查询通讯录，请稍后重试。"
const timedOut = "通讯录查询超时，请重试。"
const changed = "登录账号或招乎环境已变化，请重新搜索。"

export async function searchDirectory(
  raw: unknown,
  context: () => DirectoryContext,
  request: typeof fetch = fetch
): Promise<DirectoryPage> {
  const key = typeof raw === "string" ? raw.trim() : ""
  if (!validDirectoryKey(key)) throw new Error("请输入 2 至 80 个字符的姓名、员工号或一号通。")
  const { url, token, scope } = context()
  const form = new FormData()
  form.set("key", key)
  const signal = AbortSignal.timeout(DIRECTORY_TIMEOUT_MS)
  let response: Response
  let body: unknown
  try {
    response = await request(url, {
      method: "POST", redirect: "error", cache: "no-store", signal, body: form,
      headers: { Authorization: "Bearer " + token, Accept: "application/json" }
    })
    if (response.ok) body = await response.json()
    else await response.body?.cancel()
  } catch {
    throw new Error(signal.aborted ? timedOut : failure)
  }
  if (context().scope !== scope) throw new Error(changed)
  switch (response.status) {
    case 401:
    case 403: throw new Error("登录已失效或没有通讯录权限，请确认登录账号。")
    case 404:
    case 405: throw new Error("当前网关未提供通讯录，可先建群，再到招乎邀请成员。")
    case 429: throw new Error("查询过于频繁，请稍后重试。")
    case 503: throw new Error("通讯录服务繁忙，请稍后重试。")
    case 504: throw new Error(timedOut)
  }
  const parsed = responseSchema.safeParse(body)
  if (!response.ok || !parsed.success) throw new Error(failure)
  const users = new Map<string, DirectoryUser>()
  for (const row of parsed.data.data) users.set(row.openId, row)
  return { users: [...users.values()], hasMore: parsed.data.hasMore, scope }
}
