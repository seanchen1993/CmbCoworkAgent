import { afterEach, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { startDevZhaohu } from "../../../../scripts/dev-zhaohu"
import { DIRECTORY_TIMEOUT_MS, USER_DIRECTORY_PATH } from "../../../shared/user-directory"
import { directoryEndpoint, searchDirectory } from "./user-directory"

const prod = "https://prod.example.test/devclawim"
const st = "https://st.example.test"
const current = () => ({ url: st + USER_DIRECTORY_PATH, token: "fake-token", scope: "account" })

afterEach(() => { vi.restoreAllMocks() })

it("preserves the production proxy path, isolates ST and does not forward a token to custom addresses", () => {
  expect(directoryEndpoint("wss://prod.example.test/ws/desktop", prod, st)).toBe(prod + USER_DIRECTORY_PATH)
  expect(directoryEndpoint("wss://st.example.test/ws/desktop", prod, st + "/")).toBe(st + USER_DIRECTORY_PATH)
  expect(directoryEndpoint(null, prod, st)).toBe(prod + USER_DIRECTORY_PATH)
  expect(directoryEndpoint("wss://other.example.test/ws", prod, st)).toBeUndefined()
  expect(directoryEndpoint("wss://st.example.test/ws", prod, undefined)).toBeUndefined()
  expect(directoryEndpoint("ws://127.0.0.1/ws", prod, st)).toBeUndefined()
})

it("uses one HTTP multipart request with a 10s deadline and no extra response fields", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout")
  const user = { openId: "id", userName: "林夏", employeeId: "00012345", extra: "private" }
  const http = vi.fn<typeof fetch>(async () => Response.json({ success: true, code: "success", data: [user, user] }))
  const page = await searchDirectory("  林夏  ", current, http)
  expect(timeout).toHaveBeenCalledWith(10_000)
  expect(page.users).toEqual([{ openId: "id", userName: "林夏", employeeId: "00012345", ystId: "", orgName: "", pathName: "" }])
  expect(http).toHaveBeenCalledTimes(1)
  const [url, init] = http.mock.calls[0]
  expect(url).toBe(current().url)
  expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: "Bearer fake-token" } })
  expect((init!.body as FormData).get("key")).toBe("林夏")
})

it("rejects invalid or broad queries, stale results, timeouts and untrusted payloads", async () => {
  const http = vi.fn<typeof fetch>()
  for (const term of ["一", 123, "", "x".repeat(81), "**", "ab\ncd"])
    await expect(searchDirectory(term, current, http)).rejects.toThrow("2 至 80")
  expect(http).not.toHaveBeenCalled()
  const identity = vi.fn(current).mockReturnValueOnce({ ...current(), scope: "other" })
  http.mockResolvedValueOnce(Response.json({ success: true, code: "success", data: [] }))
  await expect(searchDirectory("林夏", identity, http)).rejects.toThrow("环境已变化")
  http.mockResolvedValueOnce(Response.json({ success: true, code: "success", data: [{ userId: "id", userName: "xx" }] }))
  await expect(searchDirectory("林夏", current, http)).rejects.toThrow("暂时无法")
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort())
  await expect(searchDirectory("林夏", current, async (_url, init) => {
    init?.signal?.throwIfAborted()
    throw Error("internal details")
  })).rejects.toThrow("查询超时")
  expect(DIRECTORY_TIMEOUT_MS).toBe(10_000)
})

it.each([[401, "登录"], [404, "可先建群"], [429, "频繁"], [502, "暂时无法"], [504, "超时"]] as const)(
  "reports a safe error for HTTP %s without retries", async (status, text) => {
    const request = vi.fn<typeof fetch>(async () => new Response("raw upstream details", { status }))
    await expect(searchDirectory("林夏", current, request)).rejects.toThrow(text)
    expect(request).toHaveBeenCalledTimes(1)
  }
)

it("uses the real local directory before any WebSocket connection and rejects anonymous requests", async () => {
  const root = await mkdtemp(join(tmpdir(), "directory-only-"))
  const mock = await startDevZhaohu(root)
  try {
    const ctx = () => ({ url: new URL(USER_DIRECTORY_PATH, mock.url).href, token: mock.token, scope: "mock" })
    expect((await fetch(ctx().url, { method: "POST" })).status).toBe(401)
    const byId = await searchDirectory("100001", ctx)
    expect(byId).toEqual(await searchDirectory("81000001", ctx))
    expect(byId.users[0].userName).toBe("林夏")
    const sameName = await searchDirectory("陈晓", ctx)
    expect(sameName.users).toHaveLength(2)
    expect(new Set(sameName.users.map(user => user.openId)).size).toBe(2)
    const wide = await searchDirectory("测试成员", ctx)
    expect(wide.users).toHaveLength(20)
    expect(wide.hasMore).toBe(true)
  } finally {
    mock.close()
    await rm(root, { recursive: true, force: true })
  }
})
