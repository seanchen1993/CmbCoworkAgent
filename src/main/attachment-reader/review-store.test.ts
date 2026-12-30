import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AttachmentReview } from "./review"
import { READ_TEXT } from "./round"
import { AttachmentVault, type VaultReference } from "./vault"

const cleanup: (() => void)[] = []
afterEach(() =>
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn())
)

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cmb-review-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const filename = join(root, "reader.sqlite")
  const key = randomBytes(32)
  let now = 1_700_000_000_000
  const host = {
    account: "test",
    key,
    isolated: () => true,
    authorized: () => true,
    now: () => now
  }
  const scope = {
    recipient: "alice",
    workspace: "w",
    threadIncarnation: "t",
    draft: "d",
    endpoint: "e"
  }
  const passages = Array.from({ length: 10 }, (_, index) => ({
    number: index + 1,
    location: "Page " + (index + 1),
    text: "original " + (index + 1)
  }))
  const original = Buffer.from(JSON.stringify(passages))
  const snapshot = {
    name: "report.txt",
    operation: "import",
    consent: true as const,
    original,
    sha256: createHash("sha256").update(original).digest("hex"),
    parserVersion: "1",
    completeTail: true,
    passages,
    figures: []
  }
  const range = { passages: passages.map((p) => p.number), figures: [] }
  const calls: number[] = []
  let behavior: "ordinary" | "early" | "fake" | "abort" | "disconnect" = "ordinary"
  const controller = new AbortController()
  const server = createServer(async (request, response) => {
    let raw = ""
    for await (const chunk of request) raw += chunk
    const messages = JSON.parse(raw).messages
    const { question, directory } = JSON.parse(messages[1].content)
    const { position, task } = JSON.parse(question)
    calls.push(position)
    if (messages.length > 2 && behavior === "abort") {
      controller.abort()
      return
    }
    if (behavior === "disconnect") {
      response.destroy()
      return
    }
    const result =
      messages.length === 2 && behavior !== "early"
        ? {
            tool_calls: [
              {
                type: "function",
                id: "read",
                function: {
                  name: READ_TEXT,
                  arguments: JSON.stringify({
                    ref: directory[0].ref,
                    op: "range",
                    range: [position, position]
                  })
                }
              }
            ]
          }
        : {
            content: JSON.stringify({
              task,
              conclusion: "private-analysis-" + position,
              quote: behavior === "fake" ? "invented" : "original " + position
            })
          }
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ choices: [{ message: { role: "assistant", ...result } }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("loopback")
  const route = {
    url: "http://127.0.0.1:" + address.port,
    model: "local",
    account: "synthetic",
    key: "provider-secret",
    inputBudget: 64000
  }
  const open = () => {
    const db = new DatabaseSync(filename)
    return { db, vault: new AttachmentVault(db, host) }
  }
  let current = open()
  cleanup.push(() => current.vault.close())
  const ref = current.vault.publish(scope, snapshot)
  const record = vi.fn()
  function review(
    options: {
      reference?: VaultReference
      question?: string
      model?: string
      signal?: AbortSignal
      positions?: number[]
      missing?: string[]
      page?: { start?: number }
    } = {}
  ) {
    const { db, vault } = current
    const reference = options.reference ?? ref
    return new AttachmentReview({
      persistence: { db, key, scope, ref: reference },
      page: options.page,
      source: options.page
        ? vault.reviewGrant(scope, reference)
        : vault.grant(scope, reference, {
            ...range,
            passages: options.positions ?? range.passages
          }),
      recipient: scope.recipient,
      record,
      signal: options.signal ?? new AbortController().signal,
      route: () => ({ ...route, model: options.model ?? route.model }),
      question: options.question ?? "verify-private-report",
      missing: options.missing ?? []
    })
  }
  return {
    review,
    calls,
    ref,
    scope,
    controller,
    range,
    snapshot,
    record,
    reopen() {
      current.vault.close()
      current = open()
    },
    get db() {
      return current.db
    },
    get vault() {
      return current.vault
    },
    behavior(value: typeof behavior) {
      behavior = value
    },
    expire() {
      now += 30 * 86_400_000
      current.vault.sweep()
    },
    raw() {
      return readFileSync(filename)
    }
  }
}

describe("durable document review", () => {
  it("resumes only the next position after reopening, including beyond eight steps", async () => {
    const f = await fixture()
    const first = f.review().progress().next!
    expect(f.db.prepare("SELECT count(*) AS n FROM reader_review").get()?.n).toBe(0)
    f.vault.submit(f.scope, f.ref)
    for (let i = 1; i <= 10; i++) {
      f.reopen()
      const review = f.review()
      const { next, total, verified } = review.progress()
      expect([total, verified, next?.position]).toEqual([10, i - 1, i])
      if (i === 1) expect(next).toEqual(first)
      if (i > 1) await expect(review.continueOne(true, first.task)).rejects.toThrow("进度")
      const progress = await review.continueOne(false, next!.task)
      expect(progress.complete).toBe(i === 10)
      expect(progress.verified).toBe(i)
      expect(f.calls).toHaveLength(i * 2)
    }
    f.reopen()
    const done = f.review()
    expect(done.progress()).toMatchObject({ verified: 10, complete: true, next: undefined })
    expect(done.progress().batches[9]).toMatchObject({
      analysis: "private-analysis-10",
      evidence: "original 10"
    })
    await expect(done.continueOne(true, first.task)).rejects.toThrow("进度")
    expect(f.calls).toHaveLength(20)
    for (const token of ["private-analysis", "verify-private-report", "provider-secret"])
      expect(f.raw().includes(token)).toBe(false)
    f.expire()
    expect(f.db.prepare("SELECT count(*) AS n FROM reader_review").get()?.n).toBe(0)
    expect(() => done.progress()).toThrow()
  })

  it("never inherits analysis across incompatible grants and purges a revoked holder", async () => {
    const f = await fixture()
    f.vault.submit(f.scope, f.ref)
    const review = f.review()
    await review.continueOne(false, review.progress().next!.task)
    const share = f.vault.share(f.scope, f.ref, f.range)
    const second = f.vault.publish(f.scope, { ...f.snapshot, operation: "second" })
    for (const options of [
      { positions: [1] },
      { reference: share },
      { reference: second },
      { model: "other" },
      { question: "other" },
      { missing: ["missing-page"] }
    ]) {
      expect(f.review(options).progress().verified).toBe(0)
    }
    f.vault.revoke(f.scope, f.ref)
    expect(() => review.progress()).toThrow()
    expect(f.review({ reference: share }).progress().verified).toBe(0)
    expect(f.db.prepare("SELECT count(*) AS n FROM reader_review").get()?.n).toBe(0)
  })

  it.each(["early", "fake"] as const)("needs a fresh signed attempt after %s", async (behavior) => {
    const f = await fixture()
    f.vault.submit(f.scope, f.ref)
    f.behavior(behavior)
    const review = f.review()
    const first = review.progress().next!.task
    await review.continueOne(false, first)
    f.reopen()
    const next = f.review()
    const second = next.progress().next!
    expect(second).toMatchObject({
      retry: true,
      position: 1,
      delivery: behavior === "fake" ? "confirmed" : "pending"
    })
    expect(second.task).not.toBe(first)
    await expect(next.continueOne(true, first)).rejects.toThrow("进度")
    await expect(next.continueOne(false, second.task)).rejects.toThrow("重复计费")
    await next.continueOne(true, second.task)
    f.reopen()
    await expect(f.review().continueOne(true, second.task)).rejects.toThrow("进度")
    f.behavior("ordinary")
    const updated = f.review()
    await updated.continueOne(true, updated.progress().next!.task)
    expect(f.calls).toHaveLength(behavior === "fake" ? 6 : 4)
    expect(f.review().progress().verified).toBe(1)
    expect(f.db.prepare("SELECT count(*) AS n FROM reader_review").get()?.n).toBe(3)
  })

  it.each(["abort", "disconnect"] as const)(
    "keeps %s unknown across restarts",
    async (behavior) => {
      const f = await fixture()
      f.vault.submit(f.scope, f.ref)
      f.behavior(behavior)
      const review = f.review({ signal: f.controller.signal })
      await expect(review.continueOne(false, review.progress().next!.task)).rejects.toThrow()
      f.reopen()
      const restored = f.review()
      const next = restored.progress().next!
      expect(next.delivery).toBe("unknown")
      await expect(restored.continueOne(true, next.task)).rejects.toThrow("不能自动重发")
      expect(f.calls).toHaveLength(behavior === "abort" ? 2 : 1)
    }
  )

  it("claims once across competing instances and refuses tampered rows", async () => {
    const f = await fixture()
    f.vault.submit(f.scope, f.ref)
    const a = f.review(),
      b = f.review()
    const task = a.progress().next!.task
    const other = a.continueOne(false, task)
    await expect(b.continueOne(false, task)).rejects.toThrow("无法保存")
    await other
    expect(f.calls).toHaveLength(2)
    expect(f.review().progress().verified).toBe(1)
    f.db.exec("UPDATE reader_review SET sealed=zeroblob(length(sealed))")
    expect(() => f.review()).toThrow("无法验证")
  })

  it("does not send before a durable claim and cannot blindly repeat after a write failure", async () => {
    const f = await fixture()
    f.vault.submit(f.scope, f.ref)
    const review = f.review()
    const task = review.progress().next!.task
    f.db.exec(
      "CREATE TRIGGER full BEFORE INSERT ON reader_review BEGIN SELECT RAISE(ABORT,'full'); END"
    )
    await expect(review.continueOne(false, task)).rejects.toThrow()
    expect(f.calls).toHaveLength(0)
    f.db.exec(
      "DROP TRIGGER full;CREATE TRIGGER full BEFORE UPDATE ON reader_review BEGIN SELECT RAISE(ABORT,'full'); END"
    )
    await expect(f.review().continueOne(false, task)).rejects.toThrow()
    expect(f.calls).toHaveLength(1)
    f.reopen()
    expect(f.review().progress().next?.delivery).toBe("unknown")
  })

  it("authenticates earlier slots independently of the visible result window", async () => {
    const f = await fixture()
    f.vault.submit(f.scope, f.ref)
    const grant = vi.spyOn(f.vault, "grant")
    const review = f.review({ page: {} })
    const initial = review.progress()
    expect(initial.batches).toHaveLength(8)
    expect(grant).not.toHaveBeenCalled()
    for (let i = 1; i <= 10; i++) {
      const step = review.progress().next!
      const result = await review.continueOne(false, step.task)
      expect(result.batches.some((b) => b.position === i && b.analysis)).toBe(true)
      expect(grant).toHaveBeenLastCalledWith(f.scope, f.ref, { passages: [i], figures: [] })
      expect(result.batches.length).toBeLessThanOrEqual(8)
    }
    expect(grant).toHaveBeenCalledTimes(10)
    f.reopen()
    const first = f.review({ page: { start: 1 } }).progress()
    const last = f.review({ page: { start: 9 } }).progress()
    expect(first.complete && last.complete).toBe(true)
    expect(first.batches.map((b) => b.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(last.batches.map((b) => b.position)).toEqual([9, 10])
    expect(
      [...first.batches, ...last.batches].every((b) => b.evidence === "original " + b.position)
    ).toBe(true)
    f.db.exec("DELETE FROM reader_review WHERE slot=0")
    expect(() => f.review({ page: { start: 9 } })).toThrow("无法验证")
  })
})
