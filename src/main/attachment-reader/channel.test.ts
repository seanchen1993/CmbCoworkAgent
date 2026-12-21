import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { approvalBytes, prepareOperation } from "./channel"
import { indexProtectedSource } from "./index-source"
import { ReaderJournal } from "./journal"
import { READ_TEXT } from "./round"

const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(close => close()) })

function fixture() {
  const journal = new ReaderJournal(new DatabaseSync(":memory:"), {
    key: randomBytes(32), account: "local", isolated: () => true, authorized: () => true
  })
  cleanup.push(() => journal.close())
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const session = new AbortController()
  const peer = {
    binding: randomUUID(), key: publicKey, disconnected: session.signal,
    authorize: () => true,
    route: () => ({ url: "http://127.0.0.1:9", model: "test", inputBudget: 30000,
      account: "local", key: "test" })
  }
  const scope = {
    workspace: "w", threadIncarnation: "t", recipient: "member", endpoint: "route", draft: "d"
  }
  function approve(request: Parameters<typeof prepareOperation>[2]) {
    const op = prepareOperation(peer, journal, request)
    const signature = sign(null, approvalBytes(peer.binding, op.nonce, request), privateKey)
    return () => op.execute(op.version, signature)
  }
  return { scope, journal, session, peer, privateKey, approve }
}

describe("protected channel protocol", () => {
  it("rejects forwarded, substituted, replayed and retired challenges", async () => {
    const { scope, journal, session, peer, privateKey, approve } = fixture()
    const request = { action: "status" as const, submission: "sample", scope }
    for (const variant of ["version", "recipient", "nonce", "client", "binding"]) {
      const op = prepareOperation(peer, journal, request)
      const payload = approvalBytes(variant === "binding" ? "unknown" : peer.binding,
        variant === "nonce" ? "old" : op.nonce,
        variant === "recipient" ? { ...request, scope: { ...scope, recipient: "other" } } : request)
      const proof = sign(null, payload,
        variant === "client" ? generateKeyPairSync("ed25519").privateKey : privateKey)
      await expect(op.execute(variant === "version" ? "0" : op.version, proof)).rejects.toThrow()
    }
    const requestOnce = approve(request)
    expect(await requestOnce()).toBeUndefined()
    await expect(requestOnce()).rejects.toThrow()
    const denied = approve(request)
    peer.authorize = () => false
    await expect(denied()).rejects.toThrow()
    peer.authorize = () => true
    const closed = approve(request)
    session.abort()
    await expect(closed()).rejects.toThrow()
  })

  it("runs ten isolated import, dispatch, verify and removal cycles with no excess text", async () => {
    const { scope, journal, peer, approve } = fixture()
    const bodies: string[] = []
    const server = createServer(async (req, res) => {
      let body = ""
      for await (const chunk of req) body += chunk
      bodies.push(body)
      const { messages } = JSON.parse(body)
      const { directory } = JSON.parse(messages[1].content)
      const answer = messages.length === 2 ? { tool_calls: [{
        id: "read", type: "function", function: { name: READ_TEXT,
          arguments: JSON.stringify({ ref: directory[0].ref, op: "tail" }) }
      }] } : { content: "ok" }
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ choices: [{ message: { role: "assistant", ...answer } }] }))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    cleanup.push(() => { server.closeAllConnections(); server.close() })
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("loopback")
    const base = peer.route()
    peer.route = () => ({ ...base, url: "http://127.0.0.1:" + address.port + "/v1/chat/completions" })
    const timings: number[] = []
    for (let i = 0; i < 10; i++) {
      const start = performance.now()
      const original = Buffer.from("NEVER_DELIVER\nTAIL_SECRET_" + i)
      const { snapshot } = await indexProtectedSource({
        original, name: "same.txt", consent: true, operation: randomUUID(),
        sha256: createHash("sha256").update(original).digest("hex")
      }, { signal: peer.disconnected, authorized: peer.authorize })
      const ref = journal.vault.publish(scope, snapshot)
      const range = { passages: [2], figures: [] }
      const task = { submission: randomUUID(), scope, question: "最后一行", sources: [{ ref, range }] }
      await approve({ action: "enqueue", task })()
      expect(await approve({ action: "send", task })()).toBe("ok")
      const status = await approve({ action: "status", submission: task.submission, scope })()
      expect(status).toMatchObject({ requests: [
        { status: "confirmed", positions: [] }, { status: "confirmed", positions: [2] }
      ] })
      await expect(approve({ action: "send", task })()).rejects.toThrow()
      await approve({ action: "revoke", scope, ref })()
      expect(() => journal.vault.grant(scope, ref, range)).toThrow()
      expect(bodies).toHaveLength((i + 1) * 2)
      expect(bodies.at(-2)).not.toContain("TAIL_SECRET")
      expect(bodies.at(-1)).toContain("TAIL_SECRET_" + i)
      timings.push(performance.now() - start)
    }
    expect(bodies.join("")).not.toMatch(/NEVER_DELIVER|data:image|image_url/)
    console.log("protected loopback timings (ms)", timings.map(Math.round),
      "bytes", bodies.slice(0, 2).map(body => Buffer.byteLength(body)))
  }, 30_000)
})
