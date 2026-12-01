import { createHash, randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { groupWorkspaceCopy } from "./group-workspace-copy"
import type { BotGroupCopiedWork } from "./thread-context"

// The Electron test uses the bundled scanner. Here enumerate the fixture's top level so we
// can exercise the filesystem, versioned attachments and retry/activation without Electron.
vi.mock("../workspace-file-scan/client", () => ({
  WorkspaceFileScanSession: class {
    constructor(_id: string, private source: string) {}
    async open() {}
    async next() {
      const entries = await readdir(this.source, { withFileTypes: true })
      return { done: true, files: entries.filter(e => !e.name.startsWith(".")).map(e => ({ path: "/" + e.name, is_dir: e.isDirectory() })) }
    }
    async close() {}
  }
}))

let root: string
let source: string
let threadId: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "group-task-dirs-")))
  vi.stubEnv("CMB_COWORK_AGENT_HOME", root)
  source = join(root, "开发目录")
  await mkdir(source)
  threadId = randomUUID()
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})
function task(title: string, path?: string): BotGroupCopiedWork {
  return { id: randomUUID(), goal: title, title, completed: false, sourceWorkspace: path }
}

it("copies only private Bot files when selected tasks reference external folders", async () => {
  const privateRoot = join(root, "bots", "workspaces", "demo")
  await mkdir(privateRoot, { recursive: true })
  const report = "排查报告.md"
  await writeFile(join(privateRoot, report), "私聊版本")
  const work = { ...task("续办"), workspaceReference: { kind: "directory" as const, path: join(root, "当前离线的目录"), originalGroupTaskDirectory: true as const } }
  const copy = await groupWorkspaceCopy.prepare("demo", threadId, [work], true)
  expect(copy.count).toBe(1)
  expect(copy.works).toEqual([work])
  expect(await groupWorkspaceCopy.prepare("demo", threadId, [work], true)).toEqual(copy)
  const installed = groupWorkspaceCopy.install("demo", threadId, "rehearsal", 1)
  const groupReport = join(installed, "私聊工作空间", report)
  expect(await readFile(groupReport, "utf8")).toBe("私聊版本")
  await writeFile(groupReport, "群聊版本")
  expect(await readFile(join(privateRoot, report), "utf8")).toBe("私聊版本")
  expect(await readdir(installed)).not.toContain("任务工作空间")
})

it("pins shared selected directories only once and keeps acknowledged attachments separate from live drafts", async () => {
  const name = "排期.txt"
  const digest = createHash("sha256").update("published").digest("hex")
  const snapshot = join(source, ".bot-deliveries", digest, name)
  await mkdir(dirname(snapshot), { recursive: true })
  await writeFile(snapshot, "published")
  await writeFile(join(source, name), "draft")
  // A user folder happens to have the same name as the delivery folder.
  await mkdir(join(source, "已交付附件"))
  const first = task("计划", source), second = task("计划", source)
  first.retained = [{ name, filePath: join(source, name), attachmentPath: snapshot, size: 9 }]
  const works = [task("默认目录"), first, second]
  const copy = await groupWorkspaceCopy.prepare("test-bot", threadId, works, true)
  expect(copy.count).toBe(1)
  expect(copy.works[0].workspaceFolder).toBe("私聊工作空间")
  expect(copy.works[1].workspaceFolder).toEqual(copy.works[2].workspaceFolder)
  expect(copy.works[1].files).toEqual(["已交付附件 2/排期.txt"])
  expect(JSON.stringify(copy.works)).not.toContain(source)
  await writeFile(join(source, name), "private-later")
  expect(await groupWorkspaceCopy.prepare("test-bot", threadId, works, true)).toEqual(copy)
  await expect(groupWorkspaceCopy.prepare("test-bot", threadId, [first], true)).rejects.toThrow(/不一致/)
  const installed = groupWorkspaceCopy.install("test-bot", threadId, "group-one", copy.count)
  const taskRoot = join(installed, copy.works[1].workspaceFolder!)
  expect(await readFile(join(taskRoot, name), "utf8")).toBe("draft")
  expect(await readFile(join(taskRoot, copy.works[1].files![0]), "utf8")).toBe("published")
  await writeFile(join(taskRoot, name), "group-later")
  expect(groupWorkspaceCopy.install("test-bot", threadId, "group-one", copy.count)).toBe(installed)
  expect(await readFile(join(taskRoot, name), "utf8")).toBe("group-later")
  expect(await readFile(join(source, name), "utf8")).toBe("private-later")
})

it("copies selected directories without reading the shared private root, even when a task points straight at it", async () => {
  const privateRoot = join(root, "bots", "workspaces", "demo")
  const scoped = join(privateRoot, "工作子目录")
  await mkdir(scoped, { recursive: true })
  await writeFile(join(scoped, "脚本.js"), "task")
  await writeFile(join(privateRoot, "仅私聊.txt"), "never expose")
  const name = "清单.txt", digest = createHash("sha256").update("confirmed").digest("hex")
  const saved = join(privateRoot, ".bot-deliveries", digest, name)
  await mkdir(dirname(saved), { recursive: true })
  await writeFile(saved, "confirmed")
  await writeFile(join(privateRoot, name), "a new private edit")
  const shared = task("共用目录", privateRoot)
  shared.retained = [{ name, filePath: join(privateRoot, name), attachmentPath: saved, size: 9 }]
  const works = [shared, task("默认目录"), task("指定子目录", scoped), task("复用子目录", scoped)]
  const copy = await groupWorkspaceCopy.prepare("demo", threadId, works, false)
  expect(copy.count).toBe(1)
  expect(copy.works[2].workspaceFolder).toBe(copy.works[3].workspaceFolder)
  expect(copy.works[0].workspaceFolder).not.toBe(copy.works[1].workspaceFolder)
  await expect(groupWorkspaceCopy.prepare("demo", threadId, works, true)).rejects.toThrow(/不一致/)
  const installed = groupWorkspaceCopy.install("demo", threadId, "new-group", 1)
  await expect(stat(join(installed, "私聊工作空间"))).rejects.toMatchObject({ code: "ENOENT" })
  const groupShared = join(installed, copy.works[0].workspaceFolder!)
  expect(await readdir(groupShared)).toEqual(["已交付附件"])
  expect(await readFile(join(groupShared, copy.works[0].files![0]), "utf8")).toBe("confirmed")
  expect(await readdir(join(installed, copy.works[1].workspaceFolder!))).toEqual([])
  expect(await readFile(join(installed, copy.works[2].workspaceFolder!, "脚本.js"), "utf8")).toBe("task")
})

it("verifies deliveries in a relocated default workspace without importing its other files", async () => {
  const name = "确认单.md", contents = "approved"
  const digest = createHash("sha256").update(contents).digest("hex")
  const attachmentPath = join(source, ".bot-deliveries", digest, name)
  await mkdir(dirname(attachmentPath), { recursive: true })
  await writeFile(attachmentPath, contents)
  await writeFile(join(source, "私人草稿.md"), "private")
  const work: BotGroupCopiedWork = {
    ...task("历史任务"), retainedWorkspace: source,
    retained: [{ name, attachmentPath, filePath: join(source, name), size: contents.length }]
  }
  const copy = await groupWorkspaceCopy.prepare("bot", threadId, [work], false)
  expect(copy.count).toBe(0)
  expect(JSON.stringify(copy.works)).not.toContain(source)
  const installed = groupWorkspaceCopy.install("bot", threadId, "group", 0)
  const dir = join(installed, copy.works[0].workspaceFolder!)
  expect(await readdir(dir)).toEqual(["已交付附件"])
  expect(await readFile(join(dir, copy.works[0].files![0]), "utf8")).toBe(contents)
})

it("keeps incomplete directories unpublished and does not accept other Bot workspaces", async () => {
  const otherBot = join(root, "bots", "workspaces", "another")
  await mkdir(otherBot, { recursive: true })
  for (const directory of [join(root, "gone"), otherBot, root]) {
    await expect(groupWorkspaceCopy.prepare("bot", threadId, [task("任务", directory)], false)).rejects.toThrow()
    await expect(readdir(join(root, "bots", "attachments", "bot"))).resolves.toEqual([])
    expect(() => groupWorkspaceCopy.install("bot", threadId, "group", 0)).toThrow(/未就绪/)
  }
})

it.skipIf(process.platform === "win32")("preserves executable scripts and ignores file links", async () => {
  const script = join(source, "run.sh")
  await writeFile(script, "#!/bin/sh\nexit 0\n")
  await chmod(script, 0o755)
  await symlink(script, join(source, "link"))
  const copy = await groupWorkspaceCopy.prepare("bot", threadId, [task("运行", source)], false)
  expect(copy.count).toBe(1)
  const installed = groupWorkspaceCopy.install("bot", threadId, "group", copy.count)
  const dir = join(installed, copy.works[0].workspaceFolder!)
  expect(await readdir(dir)).toEqual(["run.sh"])
  expect((await stat(join(dir, "run.sh"))).mode & 0o777).toBe(0o700)
})
