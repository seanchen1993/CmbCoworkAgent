import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { ReaderJournal, type ReaderTask } from "./journal"
import { READ_TEXT } from "./round"
import type { VaultHost } from "./vault"

const cleanup: (() => void)[] = []
afterEach(() =>
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn())
)

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cmb-reader-journal-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const bodies: string[] = []
  let status = 200
  let onRequest = () => {}
  const server = createServer(async (request, response) => {
    let raw = ""
    for await (const chunk of request) raw += chunk
    bodies.push(raw)
    onRequest()
    const { messages } = JSON.parse(raw)
    const ref = JSON.parse(messages[1].content).directory[1].ref
    const result =
      messages.length === 2
        ? {
            tool_calls: [
              {
                id: "private-call",
                type: "function",
                function: { name: READ_TEXT, arguments: JSON.stringify({ ref, op: "tail" }) }
              }
            ]
          }
        : { content: "answer" }
    response
      .writeHead(status, { "content-type": "application/json" })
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
    account: "test",
    model: "local",
    key: "provider-secret",
    inputBudget: 64000
  }
  let now = 1_700_000_000_000
  const host: VaultHost = {
    key: randomBytes(32),
    account: "user",
    now: () => now,
    isolated: () => true,
    authorized: () => true
  }
  function open() {
    const db = new DatabaseSync(join(root, "private.sqlite"))
    const journal = new ReaderJournal(db, host)
    cleanup.push(() => journal.close())
    return { journal, db }
  }
  const { journal, db } = open()
  function prepare(recipient = "alice"): ReaderTask {
    const scope = { recipient, workspace: "w", threadIncarnation: "one", draft: "d", endpoint: "e" }
    const sources = ["first-private", "second-private"].map((text) => {
      const original = Buffer.from(text)
      const ref = journal.vault.publish(scope, {
        name: "same.txt",
        original,
        operation: recipient + text,
        consent: true,
        parserVersion: "1",
        completeTail: true,
        sha256: createHash("sha256").update(original).digest("hex"),
        passages: [{ number: 3, text, location: "第三段" }],
        figures: []
      })
      return { ref, range: { passages: [3], figures: [] } }
    })
    return { scope, submission: "one", question: "private-question", sources }
  }
  return {
    prepare,
    journal,
    db,
    open,
    bodies,
    route,
    host,
    expire: () => {
      now += 86_400_000
    },
    reject: () => {
      status = 403
    },
    observe: (callback: () => void) => {
      onRequest = callback
    }
  }
}

const signal = new AbortController().signal

describe("trusted reader delivery journal", () => {
  it("records each actual request before the write and binds same-number positions to revisions", async () => {
    const { journal, open, route, prepare, bodies, observe } = await fixture()
    const task = prepare()
    const peer = prepare("bob")
    expect(journal.enqueue(task, route)).toBe("queued")
    expect(journal.enqueue(peer, route)).toBe("queued")
    expect(journal.enqueue(task, route)).toBe("queued")
    expect(() => journal.enqueue({ ...task, question: "other" }, route)).toThrow()
    expect(() => journal.lookup({ ...task.scope, draft: "other" }, "one")).toThrow()
    journal.close()
    const { journal: next, db } = open()
    const status = () => next.lookup(task.scope, "one")
    const attempts: unknown[] = []
    observe(() => attempts.push(status()?.requests.at(-1)?.status))
    await expect(next.run(task, () => ({ ...route, model: "another" }), signal)).rejects.toThrow()
    const result = next.run(task, () => route, signal)
    await expect(next.run(task, () => route, signal)).rejects.toThrow()
    expect(await result).toBe("answer")
    expect(attempts).toEqual(["attempted", "attempted"])
    expect(bodies[0]).not.toContain("second-private")
    expect(bodies[1]).toContain("second-private")
    expect(bodies[1]).not.toContain("first-private")
    expect(bodies[1]).not.toContain(task.sources[1].ref.revision)
    expect(status()).toMatchObject({
      state: "completed",
      requests: [
        { sequence: 1, status: "confirmed", kind: "directory" },
        {
          sequence: 2,
          status: "confirmed",
          kind: "text",
          positions: [3],
          revision: task.sources[1].ref.revision,
          toolCallDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          digest: createHash("sha256").update(bodies[1]).digest("hex")
        }
      ]
    })
    expect(next.lookup(peer.scope, "one")?.state).toBe("queued")
    expect(JSON.stringify(db.prepare("SELECT * FROM reader_journal").all())).not.toMatch(
      /private-call|private-question|provider-secret|second-private/
    )
    next.close()
    const final = open().journal
    expect(final.enqueue(task, route)).toBe("completed")
    await expect(final.run(task, () => route, signal)).rejects.toThrow()
    expect(bodies).toHaveLength(2)
  })

  it("indexes distinct evidence across reopen, upgrade and duplicate deliveries", async () => {
    const { journal, db, prepare, route, open } = await fixture()
    const task = prepare()
    const [first, second] = task.sources
    const read = async (submission: string) => {
      const input = { ...task, submission }
      journal.enqueue(input, route)
      await journal.run(input, () => route, signal)
    }
    await read("first")
    await read("second")
    const empty = { passages: [], figures: [], excerpts: [], uncertain: 0 }
    expect(journal.progress(task.scope, first.ref)).toEqual(empty)
    expect(journal.progress(task.scope, second.ref)).toEqual({ ...empty, passages: [3] })
    expect(db.prepare("SELECT count(*) AS n FROM reader_evidence").get()?.n).toBe(2)
    db.exec("DROP TRIGGER reader_track; DROP VIEW reader_witnesses; DROP TABLE reader_evidence")
    journal.close()
    const { journal: restored, db: after } = open()
    expect(restored.progress(task.scope, second.ref)).toEqual({ ...empty, passages: [3] })
    expect(() => restored.progress({ ...task.scope, recipient: "bob" }, second.ref)).toThrow()
    after.exec("UPDATE reader_journal SET proof='invalid'")
    expect(() => restored.progress(task.scope, second.ref)).toThrow()
    restored.vault.revoke(task.scope, second.ref)
    expect(() => restored.progress(task.scope, second.ref)).toThrow()
  })

  it("never scans cancelled entries or unrelated owners to compute coverage", async () => {
    const { journal, db, prepare, route } = await fixture()
    const task = prepare()
    const peer = prepare("bob")
    journal.enqueue(peer, route)
    await journal.run(peer, () => route, signal)
    for (let n = 0; n < 10; n++) {
      const submission = "cancel-" + n
      journal.enqueue({ ...task, submission }, route)
      journal.cancel(task.scope, submission)
    }
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT DISTINCT submission FROM reader_evidence WHERE material=?"
      )
      .all("any")
    expect(plan.some((row) => String(row.detail).includes("SEARCH reader_evidence"))).toBe(true)
    expect(db.prepare("SELECT count(*) AS n FROM reader_evidence").get()?.n).toBe(2)
    db.exec("UPDATE reader_journal SET proof='invalid'")
    expect(journal.progress(task.scope, task.sources[1].ref)).toEqual({
      passages: [],
      figures: [],
      excerpts: [],
      uncertain: 0
    })
    expect(() => journal.lookup(task.scope, "cancel-0")).toThrow()
    expect(() => journal.progress(peer.scope, peer.sources[1].ref)).toThrow()
  })

  it("reconciles a crash during tool delivery without replaying either request", async () => {
    const { journal, open, route, prepare, observe, bodies } = await fixture()
    const task = prepare()
    journal.enqueue(task, route)
    observe(() => {
      if (bodies.length === 2) journal.close()
    })
    await expect(journal.run(task, () => route, signal)).rejects.toThrow()
    const next = open().journal
    expect(next.lookup(task.scope, "one")).toMatchObject({
      state: "unknown",
      requests: [{ status: "confirmed" }, { status: "unknown", positions: [3] }]
    })
    for (const { ref } of task.sources)
      expect(next.progress(task.scope, ref)).toEqual({
        passages: [],
        figures: [],
        excerpts: [],
        uncertain: 1
      })
    expect(next.enqueue(task, route)).toBe("unknown")
    await expect(next.run(task, () => route, signal)).rejects.toThrow()
    expect(bodies).toHaveLength(2)
  })

  it("distinguishes explicit rejection from a confirmed response interrupted before tool use", async () => {
    const { journal, route, prepare, observe, reject, bodies } = await fixture()
    const task = prepare()
    journal.enqueue(task, route)
    let active = true
    observe(() => {
      active = false
    })
    await expect(
      journal.run(
        task,
        () => route,
        signal,
        () => {
          if (!active) throw new Error("revoked")
        }
      )
    ).rejects.toThrow()
    expect(journal.lookup(task.scope, "one")).toMatchObject({
      state: "interrupted",
      requests: [{ status: "confirmed" }]
    })
    reject()
    const peer = prepare("bob")
    journal.enqueue(peer, route)
    await expect(journal.run(peer, () => route, signal)).rejects.toThrow()
    expect(journal.lookup(peer.scope, "one")).toMatchObject({
      state: "rejected",
      requests: [{ status: "rejected" }]
    })
    expect(bodies).toHaveLength(2)
  })

  it("binds the review approval to a live version and exact question before retaining it", async () => {
    const { journal, prepare, route, bodies, host } = await fixture()
    const { scope, sources } = prepare()
    const ref = sources[0].ref
    const request = { action: "review" as const, scope, ref, question: "check this" }
    const status = await journal.review(request, () => route, signal)
    expect(status.results).toHaveLength(1)
    expect(status.results[0]).not.toHaveProperty("task")
    const step = { task: status.next!.task, retry: false }
    for (const variant of [
      { ...request, question: "another", step },
      { ...request, ref: sources[1].ref, step },
      { ...request, step: { ...step, retry: true } }
    ])
      await expect(journal.review(variant, () => route, signal)).rejects.toThrow()
    host.authorized = (action) => action !== "submit"
    await expect(journal.review({ ...request, step }, () => route, signal)).rejects.toThrow()
    expect(journal.vault.reviewGrant(scope, ref).submitted).toBe(false)
    journal.vault.revoke(scope, ref)
    await expect(journal.review(request, () => route, signal)).rejects.toThrow()
    expect(bodies).toHaveLength(0)
  })

  it("rolls back every lease and the claim when another submitted source is revoked", async () => {
    const { journal, route, prepare, expire, host, bodies } = await fixture()
    const task = prepare()
    const [first, second] = task.sources
    journal.enqueue(task, route)
    host.authorized = (action, _, ref) => action !== "submit" || ref.holder !== second.ref.holder
    await expect(journal.run(task, () => route, signal)).rejects.toThrow()
    expect(journal.lookup(task.scope, task.submission)?.state).toBe("queued")
    expect(bodies).toHaveLength(0)
    expire()
    expect(() => journal.vault.grant(task.scope, first.ref, first.range)).toThrow()
  })

  it("blocks cancelled, tampered, expired and non-isolated tasks before dispatch", async () => {
    const { journal, route, prepare, expire, host, db, bodies } = await fixture()
    const task = prepare()
    journal.enqueue(task, route)
    journal.cancel(task.scope, "one")
    await expect(journal.run(task, () => route, signal)).rejects.toThrow()
    const peer = prepare("bob")
    journal.enqueue(peer, route)
    host.isolated = () => false
    await expect(journal.run(peer, () => route, signal)).rejects.toThrow()
    host.isolated = () => true
    expire()
    expect(journal.lookup(peer.scope, "one")?.state).toBe("expired")
    db.exec("UPDATE reader_journal SET state='queued'")
    expect(() => journal.lookup(task.scope, "one")).toThrow()
    expect(bodies).toHaveLength(0)
  })
})
