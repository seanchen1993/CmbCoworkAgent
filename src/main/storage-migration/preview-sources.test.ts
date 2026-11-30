import { DatabaseSync } from "node:sqlite"
import { copyFile, cp, mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { normalizeNativePathKey } from "../utils/native-path-key"
import {
  clearTrustedToolFilePreviewMemoryForTests,
  recordTrustedToolFilePreviewSource,
  resolveTrustedToolFilePreviewSource,
  runWithTrustedToolFilePreviewContext
} from "../services/trusted-tool-file-preview"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

const state = vi.hoisted(() => ({ db: undefined as NativeSqliteAdapter | undefined }))
vi.mock("../db", () => ({ getDb: () => state.db }))

it("retains verified tool previews and revokes the entire ambiguous call when a source disappears", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "storage-preview-")))
  const source = join(temp, "source"),
    target = join(temp, "target")
  const dir = join("project-workspaces", "Mixed"),
    name = "cmbcoworkagent.sqlite"
  const saved = join(source, dir, "Kept.txt"),
    deleted = join(source, dir, "Gone.txt")
  const external = join(temp, "personal.txt")
  let db: DatabaseSync | undefined
  try {
    await mkdir(join(source, dir), { recursive: true })
    await Promise.all([saved, deleted, external].map((path) => writeFile(path, "test")))
    db = new DatabaseSync(join(source, name))
    db.exec(`
      CREATE TABLE threads(thread_id TEXT PRIMARY KEY, metadata TEXT);
      INSERT INTO threads VALUES('t','{}');
      CREATE TABLE trusted_tool_file_preview_sources(
        thread_id TEXT,tool_call_id TEXT,file_path_key TEXT,source_id TEXT,tool_name TEXT,
        operation TEXT,file_path TEXT,updated_at INTEGER,PRIMARY KEY(thread_id,tool_call_id,file_path_key));
    `)
    state.db = new NativeSqliteAdapter(db)
    const record = (toolCallId: string, path: string) =>
      runWithTrustedToolFilePreviewContext(
        { threadId: "t", toolCallId, toolName: "read_file" },
        () => recordTrustedToolFilePreviewSource(path, "read")
      )
    record("kept", saved)
    record("gone", deleted)
    record("mixed", deleted)
    record("mixed", external)
    record("outside", external)
    expect(resolveTrustedToolFilePreviewSource("t", "mixed")).toBeNull()
    const before = resolveTrustedToolFilePreviewSource("t", "kept")
    expect(before?.filePath).toBe(saved)
    db.close()
    db = undefined
    await unlink(deleted)
    await copyFile(join(source, name), join(source, name + ".bak"))
    const tree = await scanStorageTree(source)
    await cp(source, target, { recursive: true })
    await validateDataFiles(source, target, target, tree)
    for (const suffix of ["", ".bak"]) {
      clearTrustedToolFilePreviewMemoryForTests()
      db = new DatabaseSync(join(target, name + suffix))
      state.db = new NativeSqliteAdapter(db)
      const moved = join(target, dir, "Kept.txt")
      expect(resolveTrustedToolFilePreviewSource("t", "kept")).toEqual({
        ...before,
        filePath: moved
      })
      expect(resolveTrustedToolFilePreviewSource("t", "outside")?.filePath).toBe(external)
      expect(resolveTrustedToolFilePreviewSource("t", "gone")).toBeNull()
      expect(resolveTrustedToolFilePreviewSource("t", "mixed")).toBeNull()
      record("kept", moved)
      expect(
        db
          .prepare(
            "SELECT file_path_key FROM trusted_tool_file_preview_sources WHERE tool_call_id='kept'"
          )
          .all()
      ).toEqual([{ file_path_key: normalizeNativePathKey(moved) }])
      db.close()
      db = undefined
    }
  } finally {
    clearTrustedToolFilePreviewMemoryForTests()
    state.db = undefined
    db?.close()
    await rm(temp, { recursive: true, force: true })
  }
})
