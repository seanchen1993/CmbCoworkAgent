import type { FileAttachment } from "../../shared/file-attachment"
import { createHash, randomUUID } from "node:crypto"
import { setImmediate as yieldTask } from "node:timers/promises"
import type {
  AttachmentQaRecord,
  AttachmentQaSummary,
  AttachmentQaTurn
} from "../../shared/attachment-qa"
import type { NativeSqliteAdapter } from "../db/native-sqlite-adapter"

type Db = NativeSqliteAdapter
export type QaEntry = {
  /** Sealed on the first entry, including any trailing direct files and standalone images. */
  batchSize?: number
  hasDirectText?: true
  position: number
  imageCount: number
  wordDrawingOrder?: FileAttachment["wordDrawingOrder"]
  unscanned?: true
  wordText?: "word-text-2" | "word-images-3"
  size?: number
  name?: string
  sha256?: string
  project?: string
}
export type QaFile = { name: string; bytes: Uint8Array }
export type QaOwner = {
  domain: string
  thread: string
  bot?: string
  group?: string
  work?: string
  recipient?: string
  project?: string
  importerAllowed?: (bot: string) => boolean
}
export type QaSeal = { route: string; projection: string; version: string }
const chunk = 512 * 1024
const limit = 2 * 1024 * 1024 * 1024
const lifetime = 30 * 86400000
export const PENDING_DOCUMENT_LIFETIME = 60 * 60 * 1000
const denied = "附件问答已过期、损坏或不属于当前会话"
export function checksum(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex")
}

// A fully written original can still await a delivery receipt. Only confirmed
// on-demand submissions earn the full lifetime. Older archives and Bot-owned
// copies have independent receipt and retention rules.
function expireHistory(db: Db, now: number) {
  db.run("DELETE FROM attachment_qa WHERE expires<=?", [now])
  // On first install this initializer precedes the chat receipt schema.
  const table = db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_image_messages'")
  if (!table[0]?.values.length) return
  db.run(`DELETE FROM attachment_qa
    WHERE published=1 AND bot IS NULL AND group_id IS NULL AND work IS NULL AND target IS NULL
    AND json_valid(info) AND json_extract(info,'$.inline')=1
    AND json_type(info,'$.previewSubmission')='text' AND json_extract(info,'$.created')<=?
    AND NOT EXISTS (
      SELECT 1 FROM chat_image_messages c WHERE c.thread_id=attachment_qa.thread
      AND json_extract(c.images_json,'$.submissionId')=json_extract(attachment_qa.info,'$.previewSubmission')
      AND json_extract(c.images_json,'$.deliveryStatus')='confirmed'
    )`, [now - PENDING_DOCUMENT_LIFETIME])
}

export function checkHistoryCapacity(db: Db, domain: string, size: number, now = Date.now()) {
  expireHistory(db, now)
  const [used, count, local] = db.exec(
    "SELECT coalesce(sum(size),0),count(*),sum(domain=?) FROM attachment_qa", [domain]
  )[0].values[0]
  if (size + Number(used) > limit)
    throw new Error("本机附件历史容量不足（上限 2 GiB），请清理不再需要的历史附件后重试。")
  if (Number(count) >= 512 || Number(local) >= 64)
    throw new Error((Number(local) >= 64 ? "本会话附件历史已达 64 批" : "本机附件历史已达 512 批") + "，请清理不再需要的历史附件后重试。")
}

export function initializeQaHistory(db: Db) {
  db.run(`
    CREATE TABLE IF NOT EXISTS attachment_qa(
      id TEXT PRIMARY KEY, domain TEXT NOT NULL, thread TEXT NOT NULL,
      bot TEXT, target TEXT, group_id TEXT, work TEXT,
      expires INTEGER NOT NULL, size INTEGER NOT NULL, info TEXT NOT NULL,
      seal TEXT NOT NULL, manifest TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS qa_owner ON attachment_qa(domain, expires);
    CREATE TABLE IF NOT EXISTS attachment_qa_chunks(
      id TEXT NOT NULL, file_no INTEGER NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY(id, file_no, part)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS attachment_qa_turns(
      id TEXT NOT NULL, number INTEGER NOT NULL, turn TEXT NOT NULL,
      PRIMARY KEY(id, number)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS qa_thread_delete AFTER DELETE ON threads BEGIN
      DELETE FROM attachment_qa WHERE thread=OLD.thread_id;
    END;
    CREATE TRIGGER IF NOT EXISTS qa_delete AFTER DELETE ON attachment_qa BEGIN
      DELETE FROM attachment_qa_chunks WHERE id=OLD.id;
      DELETE FROM attachment_qa_turns WHERE id=OLD.id;
    END;
  `)
  // Only run on application startup. A staging row never represents a submitted question.
  db.run("DELETE FROM attachment_qa WHERE published=0")
  expireHistory(db, Date.now())
}

export type QaRevocation = { bot: string; group?: string } | { group: string } | { work: string }

export function revokeQaHistory(db: Db, key: QaRevocation) {
  if ("work" in key) db.run("DELETE FROM attachment_qa WHERE work=?", [key.work])
  else if (!("bot" in key)) db.run("DELETE FROM attachment_qa WHERE group_id=?", [key.group])
  else if (key.group)
    db.run("DELETE FROM attachment_qa WHERE group_id=? AND (bot=? OR target=?)", [
      key.group,
      key.bot,
      key.bot
    ])
  else db.run("DELETE FROM attachment_qa WHERE bot=? OR target=?", [key.bot, key.bot])
}

/** Metadata-only files and legacy envelopes have no image receipt. They still
 * replace the active batch. Keep the previous originals manageable in the archive. */
export function endPriorDocumentAccess(db: Db, thread: string) {
  db.run(
    `UPDATE attachment_qa SET info=json_remove(info,'$.messageId')
    WHERE thread=? AND json_extract(info,'$.inline')=1
    AND json_type(info,'$.messageId')='text'`,
    [thread]
  )
}

export class QaHistory {
  constructor(
    private db: Db,
    private owner: QaOwner,
    private now = Date.now
  ) {}

  private row(id: string) {
    const row = this.db.exec(
      "SELECT info,seal,manifest,bot FROM attachment_qa WHERE id=? AND domain=? AND published=1 AND expires>?",
      [id, this.owner.domain, this.now()]
    )[0]?.values[0]
    if (!row || !this.visible(row[3])) throw new Error(denied)
    return row
  }

  verify(id: string, seal: QaSeal, preview = false) {
    const row = this.row(id)
    const info = JSON.parse(String(row[0]))
    if ((!preview && info.inline && !info.messageId) || row[1] !== JSON.stringify(seal))
      throw new Error("文件解析版本、可读范围或模型配置已改变，请重新添加附件")
  }

  private visible(importer: unknown) {
    const allowed = this.owner.importerAllowed
    return !allowed || (typeof importer === "string" && allowed(importer))
  }

  private summary(raw: unknown): AttachmentQaSummary | undefined {
    const info = JSON.parse(String(raw)) as AttachmentQaSummary & { entries?: QaEntry[] }
    if (this.owner.project && info.entries?.some(entry =>
      entry.unscanned && entry.project !== this.owner.project)) return
    // Only the main process needs the manifest hashes and submission binding.
    const { id, files, recipient, model, images, created, expires, inline } = info
    return { id, files, recipient, model, images, created, expires, ...(inline ? { inline } : {}) }
  }

  list(): AttachmentQaSummary[] {
    expireHistory(this.db, this.now())
    return (
      this.db.exec(
        "SELECT info,bot FROM attachment_qa WHERE domain=? AND published=1 ORDER BY expires DESC LIMIT 64",
        [this.owner.domain]
      )[0]?.values ?? []
    )
      .filter(([, bot]) => this.visible(bot))
      .flatMap(([value]) => this.summary(value) ?? [])
  }

  // Receipt and grant must both remain live. Never recover access from
  // previewSubmission, which survives explicit revocation for local preview.
  previous(submission: string, model: string, route: string) {
    return this.db.exec(
      `SELECT a.info, a.seal FROM attachment_qa a
      JOIN chat_image_messages c ON c.thread_id=a.thread
        AND json_extract(c.images_json,'$.submissionId')=json_extract(a.info,'$.messageId')
      WHERE a.thread=? AND a.domain=? AND a.published=1 AND a.expires>?
        AND a.bot IS NULL AND a.group_id IS NULL AND a.work IS NULL AND a.target IS NULL
        AND json_extract(a.info,'$.inline')=1 AND json_extract(a.info,'$.messageId')<>?
        AND json_extract(a.info,'$.model')=? AND json_extract(a.seal,'$.route')=?
        AND json_extract(c.images_json,'$.deliveryStatus')='confirmed'
      ORDER BY c.rowid DESC`,
      [this.owner.thread, this.owner.domain, this.now(), submission, model, route]
    )[0]?.values ?? []
  }

  inline(messageId: string, preview = false) {
    const row = this.db.exec(
      `SELECT info FROM attachment_qa WHERE domain=? AND published=1
      AND expires>? AND json_extract(info,'$.inline')=1 AND json_extract(info,'$.${preview ? 'previewSubmission' : 'messageId'}')=?
      LIMIT 1`,
      [this.owner.domain, this.now(), messageId]
    )[0]?.values[0]
    if (!row) return
    return JSON.parse(String(row[0])) as AttachmentQaSummary & {
      incompleteBatch?: boolean
      entries: QaEntry[]
    }
  }

  read(id: string): AttachmentQaRecord {
    const summary = this.summary(this.row(id)[0])
    if (!summary) throw new Error(denied)
    const rows = this.db.exec("SELECT turn FROM attachment_qa_turns WHERE id=? ORDER BY number", [
      id
    ])
    return { ...summary, turns: (rows[0]?.values ?? []).map(([t]) => JSON.parse(String(t))) }
  }

  remove(id: string) {
    this.db.run("DELETE FROM attachment_qa WHERE id=? AND domain=?", [id, this.owner.domain])
  }

  async restore(id: string, check: () => void, only?: number) {
    const manifest: { name: string; size: number; sha: string }[] = JSON.parse(
      String(this.row(id)[2])
    )
    const files: QaFile[] = []
    let total = 0
    if (!Array.isArray(manifest) || !manifest.length || manifest.length > 8) throw new Error(denied)
    for (const [index, { name, size, sha }] of manifest.entries()) {
      if (only !== undefined && index !== only) continue
      if (
        !Number.isSafeInteger(size) ||
        size < 1 ||
        size > 50 * 1024 * 1024 ||
        (total += size) > 100 * 1024 * 1024
      )
        throw new Error(denied)
      const bytes = new Uint8Array(size)
      const hash = createHash("sha256")
      for (let offset = 0; offset < size; offset += chunk) {
        check()
        const data = this.db.exec(
          "SELECT data FROM attachment_qa_chunks WHERE id=? AND file_no=? AND part=?",
          [id, index, offset / chunk]
        )[0]?.values[0]?.[0]
        if (!(data instanceof Uint8Array) || data.length !== Math.min(size - offset, chunk))
          throw new Error(denied)
        bytes.set(data, offset)
        hash.update(data)
        await yieldTask()
      }
      if (hash.digest("hex") !== sha) throw new Error(denied)
      files.push({ name, bytes })
    }
    check()
    this.row(id)
    if (!files.length) throw new Error(denied)
    return files
  }

  // Stage bounded chunks outside the publish transaction. Never hold the main
  // application's write transaction across a yield or an IPC call.
  async create(
    files: readonly QaFile[],
    details: Pick<AttachmentQaSummary, "model" | "recipient" | "images"> & {
      inline?: true
      messageId?: string
      incompleteBatch?: boolean
      entries?: QaEntry[]
    },
    seal: QaSeal,
    question: string | null,
    check: () => void
  ) {
    if (!files.length || files.length > 8 ||
        files.some(f => !f.bytes.length || f.bytes.length > 50 * 1024 * 1024) ||
        files.reduce((total, f) => total + f.bytes.length, 0) > 100 * 1024 * 1024)
      throw new Error(denied)
    const id = randomUUID()
    const created = this.now()
    const info = {
      ...details,
      ...(details.entries?.some(entry => entry.unscanned) ? { previewSubmission: details.messageId } : {}),
      id,
      files: files.map((f) => f.name),
      created,
      expires: created + lifetime
    }
    const size = files.reduce((sum, f) => sum + f.bytes.length, 0)
    const { domain, thread, bot, group, work, recipient } = this.owner
    check()
    checkHistoryCapacity(this.db, domain, size, created)
    this.db.run(
      `INSERT INTO attachment_qa
      (id,domain,thread,bot,target,group_id,work,expires,size,info,seal,manifest)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        domain,
        thread,
        bot ?? null,
        recipient ?? null,
        group ?? null,
        work ?? null,
        info.expires,
        size,
        JSON.stringify(info),
        JSON.stringify(seal),
        "[]"
      ]
    )
    try {
      const manifest: { name: string; size: number; sha: string }[] = []
      for (const { name, bytes } of files) {
        const hash = createHash("sha256")
        for (let offset = 0; offset < bytes.length; offset += chunk) {
          check()
          const data = bytes.subarray(offset, offset + chunk)
          hash.update(data)
          this.db.run(
            `INSERT INTO attachment_qa_chunks SELECT id,?,?,? FROM attachment_qa
            WHERE id=? AND published=0`,
            [manifest.length, offset / chunk, data, id]
          )
          if (!this.db.getRowsModified()) throw new Error(denied)
          await yieldTask()
        }
        manifest.push({ name, size: bytes.length, sha: hash.digest("hex") })
      }
      check()
      if (details.entries?.some((entry, index) => entry.unscanned &&
          (entry.sha256 !== manifest[index]?.sha || entry.size !== manifest[index]?.size ||
          entry.name !== manifest[index]?.name)))
        throw new Error(denied)
      this.db.withImmediateWriteTransaction(() => {
        this.db.run("UPDATE attachment_qa SET published=1,manifest=? WHERE id=? AND published=0", [
          JSON.stringify(manifest),
          id
        ])
        if (!this.db.getRowsModified()) throw new Error(denied)
        if (question !== null) this.begin(id, question)
      })
      return id
    } catch (error) {
      this.remove(id)
      throw error
    }
  }

  begin(id: string, question: string) {
    this.row(id)
    const count = Number(
      this.db.exec("SELECT count(*) FROM attachment_qa_turns WHERE id=?", [id])[0].values[0][0]
    )
    if (count >= 64) throw new Error("本组问答已达 64 轮，请新建附件问答")
    this.db.run("INSERT INTO attachment_qa_turns VALUES(?,?,?)", [
      id,
      count + 1,
      JSON.stringify({ question, status: "unknown", evidence: [] })
    ])
    return count + 1
  }

  finish(id: string, number: number, turn: AttachmentQaTurn) {
    this.row(id)
    this.db.run("UPDATE attachment_qa_turns SET turn=? WHERE id=? AND number=?", [
      JSON.stringify(turn),
      id,
      number
    ])
    if (!this.db.getRowsModified()) throw new Error(denied)
  }
}
