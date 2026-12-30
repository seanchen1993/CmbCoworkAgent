import { createHash, createHmac, randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import type { GrantedDocument } from "./round"

const MiB = 1024 * 1024
const day = 86_400_000
const denied = "托管版本或授权已失效，请重新选择"
const exhausted = "托管容量不足，未保存原件"
const invalid = "无法核对托管附件"
const applicationId = 0x434d4256
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
const id = z.string().min(1).max(256)
export const scopeSchema = z.strictObject({
  workspace: id,
  threadIncarnation: id,
  draft: id,
  recipient: id,
  endpoint: id
})
export const referenceSchema = z.strictObject({
  revision: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  holder: z.uuid()
})
const positions = z
  .array(z.int().positive())
  .max(100_000)
  .refine((value) => value.every((n, i) => !i || value[i - 1] < n))
export const rangeSchema = z
  .strictObject({ passages: positions, figures: positions })
  .refine((value) => !!(value.passages.length || value.figures.length))

export type VaultScope = z.infer<typeof scopeSchema>
export type VaultReference = z.infer<typeof referenceSchema>
export type VaultRange = z.infer<typeof rangeSchema>
type Action = "publish" | "read" | "submit" | "share" | "revoke"

export interface VaultHost {
  account: string
  /** Persistent MAC key supplied by the service keystore, never stored in the database. */
  key: Uint8Array
  isolated(): boolean
  authorized(action: Action, scope: VaultScope, ref: VaultReference, range: VaultRange): boolean
  canClearDraft?(scope: VaultScope): boolean
  now?: () => number
  maxBytes?: number
}

/** Produced by the trusted parser from a stable source in the protected service.
 * Contains only eligible text records and normalized, already verified visual renditions. */
export interface VaultSnapshot {
  consent: true
  operation: string
  name: string
  parserVersion: string
  original: Uint8Array
  sha256: string
  completeTail: boolean
  missing?: readonly string[]
  passages: readonly { number: number; location: string; text: string }[]
  figures: readonly { number: number; webp: Uint8Array }[]
}

type Lease = {
  scope: VaultScope
  ref: VaultReference
  meta: Meta
  range: VaultRange
  submitted: boolean
  expires: number
}

type Piece = { kind: "text" | "image"; number: number; location: string; data: Uint8Array }
type Meta = { name: string; parserVersion: string; tail: number | null; missing?: string[] }

/** Service-only storage primitive. The caller must supply an exclusive private database
 * opened under a verified OS identity. It never accepts paths or exports source bytes.
 * It must not be instantiated by the ordinary Electron process. */
export class AttachmentVault {
  private readonly key: Buffer
  private readonly account: string
  private readonly limit: number
  private closed = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly host: VaultHost
  ) {
    this.account = id.parse(host.account)
    this.key = Buffer.from(host.key)
    this.limit = host.maxBytes ?? 1024 * MiB
    if (
      this.key.byteLength !== 32 ||
      !Number.isSafeInteger(this.limit) ||
      this.limit < 128 * 1024 ||
      this.limit > 1024 * MiB
    )
      throw new Error(invalid)
    this.check()
    const app = db.prepare("PRAGMA application_id").get()!.application_id
    const existing = db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()
    if (app !== applicationId && (app !== 0 || existing)) throw new Error(denied)
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON")
    if (app === applicationId) {
      const stored = db.prepare("SELECT proof FROM vault_account WHERE version=1").get()
      if (stored?.proof !== this.mac(["account"])) throw new Error(denied)
    }
    // Keep the rollback journal on the private volume and reserve room for its pages.
    db.exec(
      "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON"
    )
    const page = Number(db.prepare("PRAGMA page_size").get()!.page_size)
    const pages = Math.floor((this.limit - 65536) / (2 * page + 8))
    if (
      pages < 1 ||
      Number(db.prepare("PRAGMA max_page_count=" + pages).get()!.max_page_count) > pages
    )
      throw new Error(exhausted)
    if (app === 0) {
      db.exec("PRAGMA auto_vacuum=FULL")
      this.transaction(() => {
        db.exec("PRAGMA application_id=" + applicationId)
        db.exec(
          [
            "CREATE TABLE vault_account(version INTEGER PRIMARY KEY, proof TEXT NOT NULL)",
            "CREATE TABLE vault_source(revision TEXT PRIMARY KEY, operation TEXT UNIQUE, holder TEXT NOT NULL, draft TEXT NOT NULL," +
              " metadata TEXT NOT NULL, original BLOB NOT NULL, index_bytes INTEGER NOT NULL, proof TEXT NOT NULL)",
            "CREATE TABLE vault_piece(revision TEXT REFERENCES vault_source ON DELETE CASCADE," +
              " kind TEXT, position INTEGER, location TEXT NOT NULL, payload BLOB NOT NULL," +
              " sha256 TEXT NOT NULL, proof TEXT NOT NULL," +
              " PRIMARY KEY(revision,kind,position)) WITHOUT ROWID",
            "CREATE TABLE vault_holder(id TEXT PRIMARY KEY, revision TEXT REFERENCES vault_source ON DELETE CASCADE," +
              " expiry INTEGER NOT NULL, lease TEXT NOT NULL, proof TEXT NOT NULL)",
            "CREATE INDEX vault_holders ON vault_holder(revision)",
            "CREATE INDEX vault_expiry ON vault_holder(expiry)"
          ].join(";")
        )
        db.prepare("INSERT INTO vault_account VALUES(1,?)").run(this.mac(["account"]))
      })
    }
    this.sweep()
  }

  private check() {
    if (this.closed || this.host.isolated() !== true || this.host.account !== this.account)
      throw new Error(denied)
    const now = this.host.now?.() ?? Date.now()
    if (!Number.isSafeInteger(now) || now < 0) throw new Error(denied)
    return now
  }

  private mac(fields: unknown[]) {
    return createHmac("sha256", this.key)
      .update(JSON.stringify([this.account, ...fields]))
      .digest("hex")
  }

  private transaction<T>(work: () => T) {
    this.check()
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = work()
      this.check()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        this.db.exec("ROLLBACK")
      } catch {
        /* SQLite may have rolled back on SQLITE_FULL. */
      }
      if ((error as { errcode?: number }).errcode === 13) throw new Error(exhausted)
      throw error
    }
  }

  private authorize(action: Action, lease: Lease) {
    if (this.check() >= lease.expires) throw new Error(denied)
    // The protected policy can inspect an immutable snapshot without copying a long
    // position list at every cancellation point.
    Object.freeze(lease.range.passages)
    Object.freeze(lease.range.figures)
    if (
      this.host.authorized(
        action,
        Object.freeze(lease.scope),
        Object.freeze(lease.ref),
        Object.freeze(lease.range)
      ) !== true
    )
      throw new Error(denied)
  }

  private save(lease: Lease) {
    const data = JSON.stringify(lease)
    this.db
      .prepare("INSERT INTO vault_holder VALUES(?,?,?,?,?)")
      .run(lease.ref.holder, lease.ref.revision, lease.expires, data, this.mac(["lease", data]))
  }

  private lookup(scope: VaultScope, reference: VaultReference) {
    this.check()
    const ref = referenceSchema.parse(reference)
    const row = this.db
      .prepare("SELECT * FROM vault_holder WHERE id=? AND revision=?")
      .get(ref.holder, ref.revision)
    if (!row || row.proof !== this.mac(["lease", row.lease])) throw new Error(denied)
    const lease = JSON.parse(String(row.lease)) as Lease
    if (
      JSON.stringify(lease.ref) !== JSON.stringify(ref) ||
      JSON.stringify(lease.scope) !== JSON.stringify(scopeSchema.parse(scope)) ||
      lease.expires !== row.expiry ||
      this.check() >= lease.expires
    )
      throw new Error(denied)
    return lease
  }

  publish(scope: VaultScope, snapshot: VaultSnapshot): VaultReference {
    const now = this.check()
    const owner = scopeSchema.parse(scope)
    if (
      snapshot.consent !== true ||
      !id.safeParse(snapshot.operation).success ||
      !id.safeParse(snapshot.parserVersion).success ||
      !snapshot.name ||
      snapshot.name.length > 512 ||
      /[\\/\p{Cc}]/u.test(snapshot.name) ||
      typeof snapshot.completeTail !== "boolean" ||
      !(snapshot.original instanceof Uint8Array) ||
      !snapshot.original.length ||
      snapshot.original.length > (/\.(png|jpe?g|webp)$/i.test(snapshot.name) ? 20 : 50) * MiB ||
      snapshot.passages.length > 100_000 ||
      snapshot.figures.length > 256
    )
      throw new Error(invalid)
    const original = Buffer.from(snapshot.original)
    if (digest(original) !== snapshot.sha256) throw new Error(invalid)
    const range = rangeSchema.parse({
      passages: snapshot.passages.map((p) => p.number),
      figures: snapshot.figures.map((p) => p.number)
    })
    const meta: Meta = {
      name: snapshot.name,
      ...(snapshot.missing?.length
        ? { missing: z.array(z.string().max(512)).max(32).parse(snapshot.missing) }
        : {}),
      parserVersion: snapshot.parserVersion,
      tail: snapshot.completeTail ? (range.passages.at(-1) ?? null) : null
    }
    const metadata = JSON.stringify(meta)
    const pieces: Piece[] = []
    let indexBytes = Buffer.byteLength(metadata),
      imageBytes = 0
    for (const { number, location, text } of snapshot.passages) {
      if (
        !location ||
        location.length > 256 ||
        !text ||
        text.length > 8192 ||
        /[\uD800-\uDFFF]/u.test(text)
      )
        throw new Error(invalid)
      indexBytes += Buffer.byteLength(text) + Buffer.byteLength(location) + 256
      if (indexBytes > 128 * MiB) throw new Error(exhausted)
      pieces.push({ kind: "text", number, location, data: Buffer.from(text) })
    }
    for (const { number, webp } of snapshot.figures) {
      if (
        !(webp instanceof Uint8Array) ||
        webp.length < 20 ||
        webp.length > 2 * MiB ||
        (imageBytes += webp.length) > 24 * MiB
      )
        throw new Error(exhausted)
      const data = Buffer.from(webp)
      if (
        data.readUInt32LE(4) !== data.length - 8 ||
        data.toString("ascii", 0, 4) !== "RIFF" ||
        data.toString("ascii", 8, 12) !== "WEBP"
      )
        throw new Error(invalid)
      pieces.push({ kind: "image", number, location: "", data })
    }
    const operation = this.mac(["operation", snapshot.operation])
    const draft = this.mac(["draft", owner.workspace, owner.threadIncarnation, owner.draft])
    const proof = this.mac([
      "publication",
      owner,
      snapshot.sha256,
      metadata,
      operation,
      pieces.map((p) => [p.kind, p.number, p.location, digest(p.data)])
    ])
    return this.transaction(() => {
      const previous = this.db
        .prepare("SELECT revision,holder,proof FROM vault_source WHERE operation=?")
        .get(operation)
      if (previous) {
        if (previous.proof !== proof) throw new Error(denied)
        const ref = {
          revision: String(previous.revision),
          sha256: snapshot.sha256,
          holder: String(previous.holder)
        }
        this.authorize("publish", this.lookup(owner, ref))
        return ref
      }
      const used = this.db
        .prepare(
          "SELECT COUNT(*) AS n, TOTAL(length(original)) AS size," +
            " TOTAL(index_bytes) AS idx FROM vault_source WHERE draft=?"
        )
        .get(draft)!
      if (
        Number(used.n) >= 256 ||
        Number(used.size) + original.length > 100 * MiB ||
        Number(used.idx) + indexBytes > 128 * MiB
      )
        throw new Error(exhausted)
      const revision = randomUUID()
      const ref = { revision, sha256: snapshot.sha256, holder: randomUUID() }
      const lease = { scope: owner, ref, range, meta, submitted: false, expires: now + day }
      this.authorize("publish", lease)
      this.db
        .prepare("INSERT INTO vault_source VALUES(?,?,?,?,?,?,?,?)")
        .run(revision, operation, ref.holder, draft, metadata, original, indexBytes, proof)
      const insert = this.db.prepare("INSERT INTO vault_piece VALUES(?,?,?,?,?,?,?)")
      for (const item of pieces) {
        const hash = digest(item.data)
        insert.run(
          revision,
          item.kind,
          item.number,
          item.location,
          item.data,
          hash,
          this.mac(["piece", revision, item.kind, item.number, item.location, hash])
        )
      }
      this.save(lease)
      this.authorize("publish", lease)
      return ref
    })
  }

  /** Submission and same-scope copies never renew an already established deadline. */
  submit(scope: VaultScope, ref: VaultReference) {
    return this.commitSubmission(scope, [ref], (deadlines) => deadlines[0])
  }

  /** Bind the service queue claim and all submitted leases in one private SQLite transaction. */
  commitSubmission<T>(
    scope: VaultScope,
    refs: VaultReference[],
    claim: (deadlines: number[]) => T
  ) {
    return this.transaction(() =>
      claim(
        refs.map((ref) => {
          const lease = this.lookup(scope, ref)
          this.authorize("submit", lease)
          if (!lease.submitted) {
            this.db.prepare("DELETE FROM vault_holder WHERE id=?").run(ref.holder)
            lease.submitted = true
            lease.expires = this.check() + 30 * day
            this.save(lease)
          }
          return lease.expires
        })
      )
    )
  }

  private restrict(
    scope: VaultScope,
    ref: VaultReference,
    requested: VaultRange,
    action: "share" | "read"
  ) {
    const lease = this.lookup(scope, ref)
    const range = rangeSchema.parse(requested)
    for (const kind of ["passages", "figures"] as const) {
      const allowed = new Set(lease.range[kind])
      if (range[kind].some((position) => !allowed.has(position))) throw new Error(denied)
    }
    lease.range = range
    this.authorize(action, lease)
    return lease
  }

  share(scope: VaultScope, ref: VaultReference, range: VaultRange) {
    return this.transaction(() => {
      const lease = this.restrict(scope, ref, range, "share")
      if (!lease.submitted) throw new Error(denied)
      lease.ref = { ...lease.ref, holder: randomUUID() }
      this.save(lease)
      return lease.ref
    })
  }

  /** Private catalog for the re-authenticated owner. Never a renderer listing. */
  catalog(input: VaultScope) {
    const scope = scopeSchema.parse(input)
    const rows = this.db.prepare("SELECT * FROM vault_holder WHERE expiry>? ORDER BY rowid")
    const items: Array<Meta & Pick<Lease, "ref" | "range" | "expires">> = []
    for (const row of rows.iterate(this.check())) {
      if (row.proof !== this.mac(["lease", row.lease])) throw new Error(denied)
      const lease = JSON.parse(String(row.lease)) as Lease
      if (JSON.stringify(lease.scope) !== JSON.stringify(scope)) continue
      if (
        row.id !== lease.ref.holder ||
        row.revision !== lease.ref.revision ||
        row.expiry !== lease.expires ||
        items.length >= 256
      )
        throw new Error(denied)
      this.authorize("read", lease)
      items.push({ ...lease.meta, ref: lease.ref, range: lease.range, expires: lease.expires })
    }
    return items
  }

  /** Point lookup for a previously selected version, subject to the same checks as catalog. */
  describe(scope: VaultScope, reference: VaultReference) {
    const lease = this.lookup(scope, reference)
    this.authorize("read", lease)
    return { ...lease.meta, ref: lease.ref, range: lease.range, expires: lease.expires }
  }

  private guard(lease: Lease) {
    const { meta, ref } = lease
    const { sha256, revision } = ref
    let retired = false,
      change = ""
    const assertCurrent = () => {
      if (retired) throw new Error(denied)
      try {
        this.authorize("read", lease)
        // Exclusive service connection. Also invalidate on an out-of-band DB modification.
        const stamp = JSON.stringify(
          this.db.prepare("SELECT total_changes(), * FROM pragma_data_version").get()
        )
        if (stamp !== change) {
          const current = this.lookup(lease.scope, ref)
          if (current.expires !== lease.expires || current.submitted !== lease.submitted)
            throw new Error(denied)
          const source = this.db
            .prepare("SELECT metadata, original FROM vault_source WHERE revision=?")
            .get(revision)
          if (
            source?.metadata !== JSON.stringify(meta) ||
            !(source.original instanceof Uint8Array) ||
            digest(source.original) !== sha256
          )
            throw new Error(denied)
          change = stamp
        }
      } catch {
        retired = true
        throw new Error(denied)
      }
    }
    assertCurrent()
    return assertCurrent
  }

  /** Review status needs the permitted positions, not 100,000 piece descriptors.
   * Resolve just the approved position after rechecking the live lease. */
  reviewGrant(scope: VaultScope, reference: VaultReference) {
    const lease = this.lookup(scope, reference)
    const assertCurrent = this.guard(lease)
    const { ref, meta, range, submitted } = lease
    return {
      sha256: ref.sha256,
      revision: ref.revision,
      range,
      submitted,
      missing: meta.missing ?? [],
      completeTail: meta.tail !== null && meta.tail === range.passages.at(-1),
      assertCurrent,
      grant: (requested: VaultRange) => {
        assertCurrent()
        if (requested.passages.length + requested.figures.length !== 1) throw new Error(denied)
        return this.grant(lease.scope, ref, requested)
      }
    }
  }

  grant(scope: VaultScope, reference: VaultReference, requested: VaultRange): GrantedDocument {
    const lease = this.restrict(scope, reference, requested, "read")
    const { meta, ref, range } = lease
    const { sha256, revision } = ref
    const assertCurrent = this.guard(lease)
    const position = this.db.prepare(
      "SELECT location,sha256,proof,length(payload) AS size FROM vault_piece" +
        " WHERE revision=? AND kind=? AND position=?"
    )
    const describe = (kind: Piece["kind"], number: number) => {
      const row = position.get(revision, kind, number)
      if (
        !row ||
        row.proof !== this.mac(["piece", revision, kind, number, row.location, row.sha256])
      )
        throw new Error(denied)
      const read = () => {
        assertCurrent()
        const part = this.db
          .prepare("SELECT payload FROM vault_piece WHERE revision=? AND kind=? AND position=?")
          .get(revision, kind, number)
        if (!(part?.payload instanceof Uint8Array) || digest(part.payload) !== row.sha256)
          throw new Error(denied)
        assertCurrent()
        return part.payload
      }
      return { location: String(row.location), size: Number(row.size), read }
    }
    return {
      name: meta.name,
      revision,
      sha256,
      assertCurrent,
      completeTail: meta.tail !== null && meta.tail === range.passages.at(-1),
      passages: range.passages.map((number) => {
        const part = describe("text", number)
        return {
          number,
          location: part.location,
          read: async () => Buffer.from(part.read()).toString("utf8")
        }
      }),
      figures: range.figures.map((number) => {
        const part = describe("image", number)
        return { number, size: part.size, readWebp: async () => part.read() }
      })
    }
  }

  /** Delete, never enumerate, this owner's task across old routes. The task
   * boundary matches the aggregate quota. No old endpoint gains read access. */
  clearDraft(input: VaultScope) {
    const scope = scopeSchema.parse(input)
    const check = () => {
      if (this.host.canClearDraft?.(scope) !== true) throw new Error(denied)
    }
    this.transaction(() => {
      check()
      const remove = this.db.prepare("DELETE FROM vault_holder WHERE id=?")
      const ids: string[] = []
      for (const row of this.db.prepare("SELECT id,lease,proof FROM vault_holder").iterate()) {
        if (row.proof !== this.mac(["lease", row.lease])) throw new Error(denied)
        const lease = JSON.parse(String(row.lease)) as Lease
        if (lease.ref.holder !== row.id) throw new Error(denied)
        if (
          lease.scope.workspace === scope.workspace &&
          lease.scope.threadIncarnation === scope.threadIncarnation &&
          lease.scope.draft === scope.draft
        )
          ids.push(lease.ref.holder)
      }
      for (const id of ids) remove.run(id)
      check()
    })
    return this.afterRevocation()
  }

  revoke(scope: VaultScope, ref: VaultReference) {
    this.transaction(() => {
      this.authorize("revoke", this.lookup(scope, ref))
      this.db.prepare("DELETE FROM vault_holder WHERE id=?").run(ref.holder)
    })
    return this.afterRevocation()
  }

  private afterRevocation() {
    // Revocation commits before deletion. A failed purge leaves an unreachable orphan.
    try {
      this.sweep()
      return { cleanupPending: false }
    } catch {
      return { cleanupPending: true }
    }
  }

  sweep() {
    this.transaction(() => {
      this.db.prepare("DELETE FROM vault_holder WHERE expiry<=?").run(this.check())
    })
    return this.transaction(
      () =>
        this.db
          .prepare(
            "DELETE FROM vault_source WHERE NOT EXISTS" +
              " (SELECT 1 FROM vault_holder WHERE vault_holder.revision=vault_source.revision)"
          )
          .run().changes
    )
  }

  close() {
    this.closed = true
    this.key.fill(0)
    this.db.close()
  }
}
