import { randomUUID } from "node:crypto"
import { access, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { HumanMessage } from "@langchain/core/messages"
import type { CheckpointMetadata } from "@langchain/langgraph-checkpoint"
import { SqlJsSaver } from "../checkpointer/sqljs-saver"
import { openSqliteFile } from "./sqlite-file"

it.runIf(process.platform === "win32")(
  "reads and recovers derived Bot and BTW checkpoints under a 184-character root",
  async () => {
    const fixture = await realpath(await mkdtemp(join(tmpdir(), "cmb-checkpoint-path-")))
    try {
      const root = join(fixture, "a".repeat(183 - fixture.length))
      expect(root.length).toBe(184)
      const threads = join(root, "threads")
      await mkdir(threads, { recursive: true })
      const pair = randomUUID() + "-" + randomUUID()
      for (const threadId of ["btw-" + pair, "group-" + pair + "__worker__" + randomUUID()]) {
        const path = join(threads, threadId + ".sqlite")
        expect(path.length).toBeGreaterThan(260)
        const config = { configurable: { thread_id: threadId, checkpoint_ns: "" } }
        const id = randomUUID()
        const writer = new SqlJsSaver(path)
        try {
          await writer.put(
            config,
            {
              v: 1,
              id,
              ts: new Date().toISOString(),
              channel_values: { messages: [new HumanMessage("历史消息")] },
              channel_versions: { messages: 1 },
              versions_seen: {}
            },
            { source: "loop", step: 1, writes: {}, parents: {} } as CheckpointMetadata
          )
        } finally {
          await writer.close()
        }
        await rename(path, path + ".bak")
        const reader = new SqlJsSaver(path)
        try {
          expect((await reader.getTuple(config))?.checkpoint.id).toBe(id)
        } finally {
          await reader.close()
        }
        await access(path)
      }
    } finally {
      await rm(fixture, { recursive: true, force: true })
    }
  }
)

it.runIf(process.platform === "win32")(
  "keeps SQLite URI flags and physical identity on long Unicode paths with # and %",
  async () => {
    const fixture = await realpath(await mkdtemp(join(tmpdir(), "cmb-sqlite-uri-")))
    try {
      const root = join(fixture, "资料".repeat(65), "历史".repeat(65), "备份".repeat(65))
      await mkdir(root, { recursive: true })
      const path = join(root, "写入 #100%25.sqlite")
      expect(Buffer.byteLength(path)).toBeGreaterThan(1040)
      expect(() => openSqliteFile(path, undefined, "mode=rw")).toThrow()
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" })
      const writer = openSqliteFile(path)
      try {
        expect(await realpath(writer.location()!)).toBe(await realpath(path))
        writer.exec(
          "PRAGMA journal_mode=WAL; CREATE TABLE messages(id); INSERT INTO messages VALUES(1)"
        )
        writer.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO messages VALUES(2)")
        const immutable = openSqliteFile(path, { readOnly: true }, "immutable=1")
        const live = openSqliteFile(path, undefined, "mode=rw")
        try {
          expect(immutable.prepare("SELECT COUNT(*) AS n FROM messages").get()?.n).toBe(1)
          expect(live.prepare("SELECT COUNT(*) AS n FROM messages").get()?.n).toBe(2)
          expect(() => immutable.exec("DELETE FROM messages")).toThrow()
        } finally {
          immutable.close()
          live.close()
        }
      } finally {
        writer.close()
      }
    } finally {
      await rm(fixture, { recursive: true, force: true })
    }
  }
)
