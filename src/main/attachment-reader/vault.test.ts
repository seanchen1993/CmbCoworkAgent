import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import sharp from "sharp"
import { afterEach, describe, expect, it } from "vitest"
import { AttachmentReadRound, READ_TEXT, VIEW_IMAGE } from "./round"
import { AttachmentVault, type VaultHost, type VaultSnapshot } from "./vault"

const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn())
})

function storage(maxBytes = 4 * 1024 * 1024) {
  const root = mkdtempSync(join(tmpdir(), "cmb-reader-vault-"))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, "service.sqlite")
  let now = 1_700_000_000_000
  const host: VaultHost = {
    isolated: () => true,
    key: randomBytes(32),
    account: "account-a",
    authorized: () => true,
    now: () => now,
    maxBytes
  }
  const open = (override?: Partial<VaultHost>) => {
    const db = new DatabaseSync(file)
    try {
      const service = new AttachmentVault(db, override ? { ...host, ...override } : host)
      let live = true
      const close = () => {
        if (live) service.close()
        live = false
      }
      cleanup.push(close)
      return { service, db, close }
    } catch (error) {
      db.close()
      throw error
    }
  }
  return {
    open,
    host,
    days: (n: number) => {
      now += n * 86_400_000
    }
  }
}

const owner = {
  workspace: "w",
  threadIncarnation: "thread-v1",
  draft: "d1",
  recipient: "alice",
  endpoint: "route-a"
}
const tail = { passages: [2], figures: [] }
function input(operation = "upload", marker = "tail"): VaultSnapshot {
  const original = Buffer.from("first\n" + marker)
  return {
    operation,
    original,
    name: "same.txt",
    consent: true,
    parserVersion: "1",
    sha256: createHash("sha256").update(original).digest("hex"),
    completeTail: true,
    passages: [
      { number: 1, text: "first", location: "第 1 行" },
      { number: 2, text: marker, location: "第 2 行" }
    ],
    figures: []
  }
}

describe("private attachment service database", () => {
  it("checks the original and live permissions before opening one review position", async () => {
    const { open } = storage()
    const { service, db } = open()
    const ref = service.publish(owner, input())
    const draft = service.reviewGrant(owner, ref)
    expect(draft.submitted).toBe(false)
    expect(() => draft.grant({ passages: [1, 2], figures: [] })).toThrow()
    expect(() => draft.grant({ passages: [3], figures: [] })).toThrow()
    expect(() => service.reviewGrant({ ...owner, endpoint: "new" }, ref)).toThrow()
    service.submit(owner, ref)
    expect(() => draft.grant(tail)).toThrow()
    const current = service.reviewGrant(owner, ref)
    expect(current.submitted).toBe(true)
    expect(current.grant({ passages: [1], figures: [] }).completeTail).toBe(false)
    expect(await current.grant(tail).passages[0].read()).toBe("tail")
    db.prepare("UPDATE vault_source SET original=?").run(Buffer.from("another file"))
    expect(() => current.grant(tail)).toThrow()
    expect(() => service.reviewGrant(owner, ref)).toThrow()
  })

  it("purges expired drafts and submitted sources only on reopening their partition", () => {
    const { open, days } = storage()
    const first = open()
    first.service.publish(owner, input("draft"))
    const sent = first.service.publish(owner, input("sent"))
    first.service.submit(owner, sent)
    first.close()
    days(1)
    const second = open()
    expect(second.service.catalog(owner).map((row) => row.ref)).toEqual([sent])
    expect(second.db.prepare("SELECT COUNT(*) n FROM vault_source").get()?.n).toBe(1)
    second.close()
    days(29)
    const third = open()
    expect(third.service.catalog(owner)).toEqual([])
    for (const table of ["vault_source", "vault_piece", "vault_holder"])
      expect(third.db.prepare("SELECT COUNT(*) n FROM " + table).get()?.n).toBe(0)
  })

  it("allows explicit cleanup across endpoints without exposing the old route or other tasks", () => {
    const { open } = storage()
    const { service, db } = open({ canClearDraft: (scope) => scope.endpoint === "new" })
    const other = { ...owner, threadIncarnation: "different" }
    const fresh = { ...owner, endpoint: "new" }
    service.publish(owner, input("old"))
    service.publish(other, input("keep"))
    expect(service.catalog(fresh)).toEqual([])
    expect(() => service.clearDraft(owner)).toThrow()
    expect(service.clearDraft(fresh)).toEqual({ cleanupPending: false })
    expect(service.catalog(owner)).toEqual([])
    expect(service.catalog(other)).toHaveLength(1)
    expect(db.prepare("SELECT COUNT(*) n FROM vault_source").get()?.n).toBe(1)
  })
  it("restores verified originals and only grants the authorized subset to a fresh round", async () => {
    const { open, days } = storage()
    const one = open()
    const first = one.service.publish(owner, input())
    expect(one.service.publish(owner, input())).toEqual(first)
    expect(() => one.service.publish(owner, input("upload", "changed"))).toThrow()
    const source = input("second", "SECOND")
    const second = one.service.publish(owner, source)
    const deadline = one.service.submit(owner, second)
    const grant = one.service.grant(owner, second, tail)
    source.original.fill(0)
    expect(await grant.passages[0].read()).toBe("SECOND")
    one.close()
    expect(grant.assertCurrent).toThrow()
    expect(() => open({ account: "other" })).toThrow()
    expect(() => open({ key: randomBytes(32) })).toThrow()
    days(1)
    const { service } = open()
    expect(service.submit(owner, second)).toBe(deadline)
    expect(() => service.grant(owner, first, tail)).toThrow()
    const shared = service.share(owner, second, tail)
    expect(second.holder).not.toBe(second.revision)
    expect(() => service.grant(owner, { ...shared, holder: shared.revision }, tail)).toThrow()
    expect(() => service.grant(owner, shared, { passages: [1], figures: [] })).toThrow()
    const doc = service.grant(owner, shared, tail)
    expect(doc.sha256).toBe(second.sha256)
    expect(doc.revision).toBe(second.revision)
    expect(doc.completeTail).toBe(true)
    expect(doc.passages.map((p) => p.number)).toEqual([2])
    service.revoke(owner, second)
    expect(await doc.passages[0].read()).toBe("SECOND")
    const round = new AttachmentReadRound([doc], {
      assertCurrent: doc.assertCurrent,
      signal: new AbortController().signal,
      remainingTokens: 4096,
      text: true,
      image: false,
      visionToolResults: false
    })
    const [{ ref }] = round.directory()
    const request = { ref, op: "tail" }
    expect((await round.invoke("read", READ_TEXT, request)).content).toContain("SECOND")
    days(29)
    await expect(round.invoke("read", READ_TEXT, request)).rejects.toThrow()
    round.close()
    expect(service.sweep()).toBe(1)
  })

  it("checks each rendition and blocks access after changes to the holder or service", async () => {
    const { open, host } = storage()
    const { service, db } = open()
    const webp = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } })
      .webp()
      .toBuffer()
    const ref = service.publish(owner, { ...input(), figures: [{ number: 12, webp }] })
    const range = { passages: [], figures: [12] }
    for (const field of Object.keys(owner))
      expect(() => service.grant({ ...owner, [field]: "other" }, ref, range)).toThrow()
    expect(() => service.grant(owner, { ...ref, sha256: "0".repeat(64) }, range)).toThrow()
    const doc = service.grant(owner, ref, range)
    expect(doc.completeTail).toBe(false)
    expect(doc.passages).toEqual([])
    const round = new AttachmentReadRound([doc], {
      assertCurrent: doc.assertCurrent,
      signal: new AbortController().signal,
      remainingTokens: 4096,
      text: false,
      image: true,
      visionToolResults: true,
      limits: { estimatedTokensPerImage: 128 }
    })
    const request = { ref: round.directory()[0].ref, figureId: 12 }
    expect(JSON.stringify(await round.invoke("figure", VIEW_IMAGE, request))).toContain(
      webp.toString("base64")
    )
    host.authorized = () => false
    await expect(round.invoke("figure", VIEW_IMAGE, request)).rejects.toThrow()
    round.close()
    host.authorized = () => true
    expect(doc.assertCurrent).toThrow()
    const another = service.grant(owner, ref, range)
    db.exec("UPDATE vault_piece SET payload=x'00' WHERE kind='image'")
    await expect(another.figures[0].readWebp()).rejects.toThrow()
    db.exec("UPDATE vault_source SET original=x'00'")
    expect(another.assertCurrent).toThrow()
    expect(() => service.grant(owner, ref, range)).toThrow()
  })

  it("rejects unsigned, oversized or revoked publications before exposure and rolls back partial writes", () => {
    const { host, open } = storage(256 * 1024)
    expect(() => open({ isolated: () => false })).toThrow()
    const { service, db } = open()
    expect(() => service.publish(owner, { ...input(), sha256: "a".repeat(64) })).toThrow()
    expect(() =>
      service.publish(owner, { ...input(), consent: false } as unknown as VaultSnapshot)
    ).toThrow()
    const original = Buffer.alloc(260 * 1024, "x")
    expect(() =>
      service.publish(owner, {
        ...input(),
        original,
        sha256: createHash("sha256").update(original).digest("hex")
      })
    ).toThrow()
    let checks = 0
    host.authorized = () => ++checks < 2
    expect(() => service.publish(owner, input())).toThrow()
    for (const table of ["vault_source", "vault_piece", "vault_holder"])
      expect(db.prepare("SELECT 1 FROM " + table).get()).toBeUndefined()
    host.authorized = () => true
    const ref = service.publish(owner, input())
    const grant = service.grant(owner, ref, tail)
    host.isolated = () => false
    expect(grant.assertCurrent).toThrow()
    expect(() => service.grant(owner, ref, tail)).toThrow()
  })

  it("commits revocation before a failed purge, then reconciles the orphan on restart", async () => {
    const { open } = storage()
    const { service, db, close } = open()
    const ref = service.publish(owner, input())
    const grant = service.grant(owner, ref, tail)
    db.exec(
      "CREATE TRIGGER full BEFORE DELETE ON vault_source BEGIN SELECT RAISE(ABORT,'full'); END"
    )
    expect(service.revoke(owner, ref)).toEqual({ cleanupPending: true })
    await expect(grant.passages[0].read()).rejects.toThrow()
    expect(() => service.grant(owner, ref, tail)).toThrow()
    expect(db.prepare("SELECT 1 FROM vault_source").get()).toBeTruthy()
    db.exec("DROP TRIGGER full")
    close()
    const recovered = open()
    for (const table of ["vault_source", "vault_piece", "vault_holder"])
      expect(recovered.db.prepare("SELECT 1 FROM " + table).get()).toBeUndefined()
  })
})
