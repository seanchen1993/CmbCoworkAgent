import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Message } from "../types"
import { prepareGroupWorkFiles, privateChatLine, releaseUnboundGroupFiles } from "./group-chat-copy"

let root: string
let source: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "bot-group-copy-")))
  vi.stubEnv("CMB_COWORK_AGENT_HOME", root)
  source = join(root, "private-task")
  await mkdir(source)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function publish(text: string, name = "彩排安排.md") {
  const digest = createHash("sha256").update(text).digest("hex")
  const attachmentPath = join(source, ".bot-deliveries", digest, name)
  await mkdir(dirname(attachmentPath), { recursive: true })
  await writeFile(attachmentPath, text)
  return { filePath: join(source, name), name, attachmentPath, size: Buffer.byteLength(text) }
}

it("gives the group independent bytes of only the acknowledged file versions", async () => {
  const first = await publish("已交付的版本一"),
    second = await publish("已交付的版本二")
  await writeFile(first.filePath, "私聊刚改过的版本")
  await writeFile(join(source, "草稿.md"), "私聊过程文件")
  const input = {
    id: randomUUID(),
    title: "彩排",
    goal: "核对安排",
    completed: false,
    sourceWorkspace: source,
    retained: [first, second]
  }
  const copy = await prepareGroupWorkFiles("demo", input)
  const workspace = copy.workspace!
  expect(copy.files).toEqual(["彩排安排.md", "2-彩排安排.md"])
  expect((await readdir(workspace)).sort()).toEqual([...copy.files!].sort())
  expect(await readFile(join(workspace, first.name), "utf8")).toBe("已交付的版本一")
  expect(await readFile(join(workspace, copy.files![1]), "utf8")).toBe("已交付的版本二")
  expect(JSON.stringify(copy)).not.toContain(source)
  await writeFile(join(workspace, first.name), "群里的修改")
  expect(await readFile(first.filePath, "utf8")).toBe("私聊刚改过的版本")
  expect(await readFile(first.attachmentPath, "utf8")).toBe("已交付的版本一")
  await releaseUnboundGroupFiles(input.id)
  await expect(readdir(workspace)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await readFile(first.attachmentPath, "utf8")).toBe("已交付的版本一")
})

it("rejects changed bytes and plain workspace paths before a binding can be issued", async () => {
  const file = await publish("AAA")
  const input = {
    id: randomUUID(),
    title: "彩排",
    goal: "核对安排",
    completed: false,
    sourceWorkspace: source
  }
  await writeFile(file.attachmentPath, "BBB")
  await expect(prepareGroupWorkFiles("demo", { ...input, retained: [file] })).rejects.toThrow(
    /已变化/
  )
  await expect(
    prepareGroupWorkFiles("demo", {
      ...input,
      retained: [{ ...file, attachmentPath: file.filePath }]
    })
  ).rejects.toThrow(/无法确认/)
  expect(await readdir(join(root, "bots", "workspaces", "group-copy-" + input.id))).toEqual([])
})

it("copies visible user and assistant text without tools, thinking, or withheld input", () => {
  const line = (role: Message["role"], content: string, other: Partial<Message> = {}) =>
    ({ id: "user-entry", role, content, ...other }) as Message
  expect(privateChatLine(line("tool", "服务日志"))).toBeNull()
  expect(
    privateChatLine(
      line("assistant", "中间过程", { tool_calls: [{ id: "call", name: "read", args: {} }] })
    )
  ).toBeNull()
  expect(privateChatLine(line("assistant", "<think>内部思考</think>周五彩排"))).toEqual({
    role: "assistant",
    text: "周五彩排"
  })
  expect(privateChatLine(line("user", "旧正文"), null)).toBeNull()
  expect(privateChatLine(line("user", "旧正文"), "核对彩排")).toEqual({
    role: "user",
    text: "核对彩排"
  })
})
