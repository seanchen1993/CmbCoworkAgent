import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { TURN_FILES_SCHEMA } from "../services/turn-file-schema"
import { savedPatch } from "../services/turn-file-store"
import { migrateTurnFileHistory } from "./turn-file-history"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

describe("relocating turn file history", () => {
  let db: DatabaseSync
  const managed = "C:/old/project-workspaces/demo"
  const external = "C:/elsewhere"
  const target = "D:/new/project-workspaces/demo"
  const relocate = (value: string) =>
    value.startsWith(managed) ? target + value.slice(managed.length) : value

  beforeEach(() => {
    db = new DatabaseSync(":memory:")
    db.exec(TURN_FILES_SCHEMA)
    const insert = db.prepare(
      `INSERT INTO turn_file_changes
         (thread,turn,root,path,note,shell,added,removed,bytes,guard,predecessor,original,result)
       VALUES ('thread',?,?, 'demo.txt','',0,1,1,4,'old-inode','previous',?,?)`
    )
    for (const root of [managed, external])
      insert.run(root, root, Buffer.from("a\n"), Buffer.from("b\n"))
  })
  afterEach(() => db.close())

  it("keeps saved patches and disables stale rewind only for copied workspaces", async () => {
    const backup = managed + "/retained.bak"
    db.prepare("UPDATE turn_file_changes SET recovery_path=? WHERE root=?").run(backup, managed)
    migrateTurnFileHistory(db, relocate)
    const row = db.prepare("SELECT * FROM turn_file_changes WHERE root=?").get(target)!
    expect(row).toMatchObject({ guard: null, predecessor: null, recovery_path: relocate(backup) })
    expect(await savedPatch(db, "thread", managed, Number(row.id))).toContain("+b")
    expect(
      db.prepare("SELECT guard,predecessor FROM turn_file_changes WHERE root=?").get(external)
    ).toEqual({ guard: "old-inode", predecessor: "previous" })
  })

  it("requires interrupted rewind to be resolved before moving its checkout", () => {
    db.prepare("UPDATE turn_file_changes SET state='applying' WHERE root=?").run(managed)
    expect(() => migrateTurnFileHistory(db, relocate)).toThrow("未完成的文件撤销")
    expect(db.prepare("SELECT guard FROM turn_file_changes WHERE root=?").get(managed)?.guard).toBe(
      "old-inode"
    )
  })
})

it.each(
  [
    ["predecessor", "recovery_path", "text_encodings"],
    ["recovery_path", "text_encodings"],
    ["text_encodings"]
  ].map((missing) => ({ missing }))
)("migrates a main backup predating $missing", async ({ missing }) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "turn-history-move-")))
  const source = join(temp, "source"),
    target = join(temp, "target")
  const workspace = join("project-workspaces", "demo")
  const filename = "cmbcoworkagent.sqlite"
  try {
    await mkdir(join(source, workspace), { recursive: true })
    for (const suffix of ["", ".bak"]) {
      const db = new DatabaseSync(join(source, filename + suffix))
      try {
        db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
        db.exec(TURN_FILES_SCHEMA)
        db.prepare(
          `INSERT INTO turn_file_changes
          (thread,turn,root,path,note,shell,bytes,guard,original,result,predecessor)
          VALUES('thread','turn',?,'note.txt','',0,2,'old-inode',X'61',X'62','prior')`
        ).run(join(source, workspace))
        if (suffix) {
          for (const column of missing)
            db.exec("ALTER TABLE turn_file_changes DROP COLUMN " + column)
        }
      } finally {
        db.close()
      }
    }
    const tree = await scanStorageTree(source)
    await cp(source, target, { recursive: true })
    await validateDataFiles(source, target, target, tree)
    for (const suffix of ["", ".bak"]) {
      const db = new DatabaseSync(join(target, filename + suffix), { readOnly: true })
      try {
        const row = db
          .prepare("SELECT *,hex(original) AS before,hex(result) AS after FROM turn_file_changes")
          .get()!
        expect(row).toMatchObject({
          root: join(target, workspace),
          guard: null,
          before: "61",
          after: "62"
        })
        if (suffix) {
          for (const column of missing) expect(row).not.toHaveProperty(column)
        }
        if ("predecessor" in row) expect(row.predecessor).toBeNull()
      } finally {
        db.close()
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
