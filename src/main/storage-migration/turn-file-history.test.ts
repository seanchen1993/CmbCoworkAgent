import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { TURN_FILES_SCHEMA } from "../services/turn-file-schema"
import { savedPatch } from "../services/turn-file-store"
import { migrateTurnFileHistory } from "./turn-file-history"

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
