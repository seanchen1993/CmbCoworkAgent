import { mockDecisionTurn } from "../decision/test-fixtures"
import { delimiter } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { LocalCallBridge } from "../local-call-bridge"
import { withHookBridge } from "./bridge"

const request = globalThis.fetch

function post(url: string, token: string, body = {}) {
  return request(url, {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    body: JSON.stringify(body)
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("per-command bridge", () => {
  it("keeps code_exec metadata and call envelopes and rejects an unrelated token", async () => {
    const invoke = vi.fn(async () => ({ text: "answer" }))
    const bridge = new LocalCallBridge({ listTools: async () => [{ toolId: "one" }], invoke })
    const { bridgeUrl, token } = await bridge.start()
    try {
      expect((await post(bridgeUrl + "/call", "wrong")).status).toBe(401)
      expect(invoke).not.toHaveBeenCalled()
      expect(await (await post(bridgeUrl + "/meta", token)).json()).toEqual({
        tools: [{ toolId: "one" }]
      })
      const call = { idOrAlias: "one", args: { text: "hello" } }
      expect(await (await post(bridgeUrl + "/call", token, call)).json()).toEqual({
        result: { text: "answer" }
      })
      expect(invoke).toHaveBeenCalledWith("one", call.args)
    } finally {
      await bridge.close()
    }
    await expect(post(bridgeUrl + "/meta", token)).rejects.toThrow()
  })

  it("returns 413 without invoking the service for oversized requests", async () => {
    const invoke = vi.fn()
    const bridge = new LocalCallBridge({ invoke }, 1024)
    const { bridgeUrl, token } = await bridge.start()
    try {
      const response = await post(bridgeUrl + "/call", token, { data: "x".repeat(1025) })
      expect(response.status).toBe(413)
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      await bridge.close()
    }
  })

  it("limits hook calls to one execution and its own file list", async () => {
    const env: Record<string, string> = { PYTHONPATH: "original" }
    let url = ""
    const context = { workspacePath: process.cwd() }
    await withHookBridge("Stop", context, env, 2000, undefined, async () => {
      expect(env.PYTHONPATH.endsWith(delimiter + "original")).toBe(true)
      url = "http://127.0.0.1:" + env.DEVCLAW_HOOK_PORT
      const token = env.DEVCLAW_HOOK_TOKEN
      expect((await post(url + "/meta", token)).status).toBe(404)
      const call = { idOrAlias: "get_changed_diff", args: { files: ["not-in-turn"] } }
      const response = await post(url + "/call", token, call)
      expect(await response.json()).toMatchObject({ result: { reason: "invalid_files" } })
    })
    await expect(post(url + "/call", env.DEVCLAW_HOOK_TOKEN)).rejects.toThrow()
  })

  it("cancels an in-flight model request when the hook deadline expires", async () => {
    mockDecisionTurn()
    const send = vi.fn(
      (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", reject))
    )
    vi.stubGlobal("fetch", send)
    const env: Record<string, string> = {}
    await withHookBridge("Stop", {}, env, 250, undefined, async () => {
      const response = await post(
        "http://127.0.0.1:" + env.DEVCLAW_HOOK_PORT + "/call",
        env.DEVCLAW_HOOK_TOKEN,
        {
          idOrAlias: "decide",
          args: {
            input: "test",
            questions: [{ name: "q", type: "predicate", instructions: "Valid?" }]
          }
        }
      )
      expect(await response.json()).toMatchObject({ result: { ok: false, reason: "cancelled" } })
      expect(send).toHaveBeenCalledOnce()
    })
  })

  it("keeps ordinary commands working when a local port is unavailable", async () => {
    vi.spyOn(LocalCallBridge.prototype, "start").mockRejectedValueOnce(new Error("unavailable"))
    const env: Record<string, string> = {
      DEVCLAW_HOOK_TOKEN: "stale",
      DECISION_API_KEY__test: "key"
    }
    await withHookBridge("Stop", {}, env, 1000, undefined, async () => {
      expect(env.DEVCLAW_HOOK_TOKEN).toBeUndefined()
      expect(env.DECISION_API_KEY__test).toBeUndefined()
      expect(env.PYTHONPATH).toBeTruthy()
    })
  })
})
