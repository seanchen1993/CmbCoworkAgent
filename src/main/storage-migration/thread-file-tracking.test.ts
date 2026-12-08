import { cp, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

describe("thread file tracking through data relocation", () => {
  const main = "cmbcoworkagent.sqlite"
  const workspace = join("project-workspaces", "测试项目")
  let root: string, source: string, target: string, payload: string

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "cmb-tracked-files-")))
    source = join(root, "source")
    target = join(root, "target")
    payload = join(root, "stage")
    await mkdir(join(source, workspace), { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const seed = (metadata: object) => {
    const db = new DatabaseSync(join(source, main))
    try {
      db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY, metadata TEXT)")
      db.prepare("INSERT INTO threads VALUES (?,?)").run("historical", JSON.stringify(metadata))
    } finally {
      db.close()
    }
  }

  const read = (dir: string, file = main) => {
    const db = new DatabaseSync(join(dir, file), { readOnly: true })
    try {
      return JSON.parse(String(db.prepare("SELECT metadata FROM threads").get()?.metadata))
    } finally {
      db.close()
    }
  }

  const convert = async () => {
    const tree = await scanStorageTree(source)
    await cp(source, payload, { recursive: true })
    await validateDataFiles(source, payload, target, tree)
  }

  it("relocates only managed paths in both the current database and its recovery copy", async () => {
    const existing = join(workspace, "edited.ts")
    const removed = join(workspace, "deleted.ts")
    await writeFile(join(source, existing), "edited on the original disk")
    const external = join(source + "-project", "file.ts")
    const userCheckout = join(source, "my-checkout", "file.ts")
    const escaped = join(source, workspace) + sep + ["..", "..", "my-checkout", "file.ts"].join(sep)
    const content = "const dataRoot = " + JSON.stringify(source)
    const snapshots = [
      { ts: "2026-12-01", exists: true, content },
      { ts: "2026-12-02", exists: false, content: null }
    ]
    const metadata = (dir: string) => ({
      workspacePath: join(dir, workspace),
      llmModifiedFiles: [join(dir, existing), "src/relative.ts", external, userCheckout, escaped],
      llmRecentlyRevertedFiles: [join(dir, removed), "relative.ts"],
      llmFileHistory: {
        [join(dir, removed)]: snapshots,
        "relative.ts": snapshots,
        [external]: snapshots,
        ["__proto__"]: snapshots
      }
    })
    seed(metadata(source))
    await copyFile(join(source, main), join(source, main + ".bak"))
    await convert()
    for (const name of [main, main + ".bak"]) {
      expect(read(source, name)).toEqual(metadata(source))
      expect(read(payload, name)).toEqual(metadata(target))
      expect(Object.hasOwn(read(payload, name).llmFileHistory, "__proto__")).toBe(true)
    }
  })

  it("stops before merging two file histories that would share a target key", async () => {
    const old = join(source, workspace, "file.ts")
    const moved = join(target, workspace, "file.ts")
    const metadata = { llmFileHistory: { [old]: [], [moved]: [] } }
    seed(metadata)
    await expect(convert()).rejects.toThrow("文件历史路径发生冲突")
    expect(read(source)).toEqual(metadata)
    expect(read(payload)).toEqual(metadata)
  })

  it.runIf(process.platform === "win32")(
    "retains quoted Windows paths and their distinct history keys",
    async () => {
      const external = `  "${join(source, "external project", "file.ts")}" `
      const relative = '  "src/relative file.ts" '
      const metadata = (dir: string) => {
        const plain = join(dir, workspace, "file $&.ts")
        const quoted = `\t"${plain.replaceAll("\\", "/")}"  `
        return {
          llmModifiedFiles: [quoted, plain, external, relative],
          llmRecentlyRevertedFiles: [quoted, external, relative],
          llmFileHistory: {
            [quoted]: [{ content: "quoted history" }],
            [plain]: [{ content: "plain history" }],
            [external]: [],
            [relative]: []
          }
        }
      }
      seed(metadata(source))
      await convert()
      const moved = read(payload)
      expect(moved).toEqual(metadata(target))
      expect(Object.keys(moved.llmFileHistory)).toEqual(
        Object.keys(metadata(target).llmFileHistory)
      )
    }
  )

  it.runIf(process.platform === "win32")(
    "rejects a new collision with a quoted target history alias",
    async () => {
      const old = join(source, workspace, "file.ts")
      const targetKey = ` "${join(target, workspace, "FILE.TS").replaceAll("\\", "/")}" `
      const metadata = { llmFileHistory: { [targetKey]: [], [old]: [] } }
      seed(metadata)
      await expect(convert()).rejects.toThrow("文件历史路径发生冲突")
      expect(read(source)).toEqual(metadata)
      expect(read(payload)).toEqual(metadata)
    }
  )

  it.runIf(process.platform !== "win32")("retains literal POSIX quote characters", async () => {
    const named = 'file "with quotes".ts'
    const metadata = (dir: string) => ({
      llmModifiedFiles: [join(dir, workspace, named), `"${join(source, workspace, named)}"`]
    })
    seed(metadata(source))
    await convert()
    expect(read(payload)).toEqual(metadata(target))
  })

  it.each(["unrecognized", "llmModifiedFiles", "llmFileHistory"])(
    "retains the guard for unknown path data nested within %s",
    async (key) => {
      const path = join(source, workspace, "later.ts")
      const metadata = {
        [key]:
          key === "llmFileHistory" ? { "foo.ts": [{ futurePath: path }] } : [{ futurePath: path }]
      }
      seed(metadata)
      await expect(convert()).rejects.toThrow("尚未识别的托管路径字段：" + key)
      expect(read(source)).toEqual(metadata)
    }
  )
})
