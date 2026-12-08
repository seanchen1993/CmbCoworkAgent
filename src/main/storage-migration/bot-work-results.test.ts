import { DatabaseSync } from "node:sqlite"
import { describe, it, expect } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotStore } from "../bots/store"
import type { BotDeliveredFile } from "../../shared/bots/file-delivery"
import { convertBotWorkResult } from "./bot-work-results"

const old = "C:/data/bots/workspaces/owner"
const next = "D:/data/bots/workspaces/owner"
const file = { filePath: old + "/report.csv", name: "report.csv", size: 9 }
const move = (value: string) => value.replace(old, next)
const convert = (field: string, raw: string) =>
  convertBotWorkResult(
    field,
    raw,
    { path: move, hasOldRoot: (value) => value.includes(old), interimDeliveryPath: move },
    (files: BotDeliveredFile[]) =>
      files.map((item) => ({
        ...item,
        filePath: move(item.filePath),
        ...(item.attachmentPath && { attachmentPath: move(item.attachmentPath) })
      }))
  )

describe("stored Bot work results", () => {
  it("preserves task and call identity when migrating real BotStore review evidence", () => {
    const native = new DatabaseSync(":memory:")
    const db = new NativeSqliteAdapter(native)
    try {
      const store = new BotStore(db)
      const bot = store.create({
        name: "Author",
        instructions: "",
        color: "#123456",
        modelRef: null
      })
      const { task } = store.createWork({
        botId: bot.id,
        operationId: "report",
        title: "Report",
        goal: "Make report"
      })
      store.transition(task.id, "running")
      store.recordPreparedInput(task.id, task.message)
      expect(store.armWorkResultReview(task.id, "incarnation")).toBe(true)
      store.recordWorkResultEvidence(task.id, {
        callId: "call",
        assistantMessageId: "reply",
        files: [file]
      })
      const raw = native
        .prepare("SELECT work_review_evidence_json AS value FROM bot_tasks WHERE id=?")
        .get(task.id)?.value
      expect(typeof raw).toBe("string")
      const migrated = convert("bot_tasks.work_review_evidence_json", String(raw))!
      native
        .prepare("UPDATE bot_tasks SET work_review_evidence_json=? WHERE id=?")
        .run(migrated, task.id)
      expect(JSON.parse(migrated).deliveries).toMatchObject([
        {
          sourceTaskId: task.id,
          callId: "call",
          assistantMessageId: "reply",
          file: { ...file, filePath: move(file.filePath) }
        }
      ])
    } finally {
      db.close()
    }
  })

  it("keeps original commands and output when moving the recorded execution directory", () => {
    const result = { cwd: old, command: "echo " + old, output: old }
    expect(
      JSON.parse(convert("bot_commands.continuation_result_json", JSON.stringify(result))!)
    ).toEqual({ ...result, cwd: next })
  })

  it("maps publication alternatives and escaped interim delivery keys without editing prose", () => {
    const item = { file, callId: "call", fileIndex: 0 }
    const publication = {
      id: "id",
      workId: "work",
      executionTaskId: "task",
      summary: old,
      attachments: [item],
      alternative: { attachments: [item] }
    }
    const row = JSON.parse(convert("bot_work_commands.receipt", JSON.stringify(publication))!)
    expect(row.summary).toBe(old)
    expect(row.attachments[0].file.filePath).toBe(move(file.filePath))
    expect(row.alternative.attachments).toEqual(row.attachments)
    const key = JSON.stringify([file.filePath, null])
    const review = { outcome: { text: old }, interimFiles: [key] }
    expect(JSON.parse(convert("bot_work_items.work_review_json", JSON.stringify(review))!)).toEqual(
      { ...review, interimFiles: [JSON.stringify([move(file.filePath), null])] }
    )
  })

  it("retains a peer's output binding to the exact converted receipt", () => {
    const origin = {
      kind: "bot",
      replyFiles: [file],
      replyOutputBindings: { report: file.filePath },
      outputFiles: ["report"]
    }
    const updated = JSON.parse(convert("bot_tasks.origin_json", JSON.stringify(origin))!)
    expect(updated.replyOutputBindings.report).toBe(updated.replyFiles[0].filePath)
    expect(() =>
      convert(
        "bot_tasks.origin_json",
        JSON.stringify({ ...origin, replyOutputBindings: { report: "unrelated" } })
      )
    ).toThrow("不一致")
  })
})
