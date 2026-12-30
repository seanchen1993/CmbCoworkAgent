import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { link, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { IpcMain } from "electron"
import type { LocalBotHost } from "../bots/host"
import { snapshotBotDeliveryFile } from "../bots/file-copy"
import { resolveExternalFileReadGrant, revokeExternalFileReadGrantsForThread } from "../services/external-file-read-tokens"

const fixture = vi.hoisted(() => ({
  root: "",
  open: vi.fn(),
  save: vi.fn(),
  imFileWorkspace: vi.fn(),
  sendImGroupFile: vi.fn(),
  getThreadCore: vi.fn(),
  getThreadMessagesByIds: vi.fn(),
  getThreadMessagesAfterAnyId: vi.fn(),
  getBot: vi.fn(),
  getWork: vi.fn(),
  imGateway: { binding: vi.fn() }
}))
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => ({}) },
  dialog: { showSaveDialog: fixture.save, showOpenDialog: fixture.open }
}))
vi.mock("../app-data-root", () => ({ getCmbCoworkAgentDataRoot: () => fixture.root }))
vi.mock("../db", () => ({
  getThreadCore: fixture.getThreadCore,
  getThreadMessagesByIds: fixture.getThreadMessagesByIds,
  getThreadMessagesAfterAnyId: fixture.getThreadMessagesAfterAnyId
}))
vi.mock("../services/im/remote-grant-store", () => ({ imRemoteGrantStore: { getThreadGrant: vi.fn() } }))
vi.mock("../bots/runtime-adapter", () => ({
  prepareBotThread: () => {
    throw new Error("Downloading must not initialize an execution thread")
  }
}))
vi.mock("../file-attachment-parser/client", () => ({ getFileAttachmentParserClient: vi.fn() }))
vi.mock("../workspace-file-scan/manager", () => ({
  openWorkspaceFileScan: vi.fn(),
  readWorkspaceFileScanPage: vi.fn(),
  cancelWorkspaceFileScan: vi.fn(),
  cancelWorkspaceFileScansForOwner: vi.fn()
}))

import { registerBotFileHandlers } from "./bot-files"
import { openWorkspaceFileScan, readWorkspaceFileScanPage } from "../workspace-file-scan/manager"

let groupDirectory: string, taskDirectory: string, snapshot: string, destination: string
const contents = Buffer.from("Retained task attachment\n中文交付内容\n")
let work: {
  id: string
  botId: string
  source?: { transport: string; bindingId: string; personal?: boolean }
  workspace?: { kind: string; path: string; projectId?: string; projectName?: string }
}

function register() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  registerBotFileHandlers(
    { handle: (name, handler) => handlers.set(name, handler) } as unknown as IpcMain,
    () => fixture as unknown as LocalBotHost
  )
  const event = { sender: { id: 1 } }
  return (path: string, ...workIds: unknown[]) =>
    handlers.get("bots:files:export-im")!(
      event,
      "local",
      "bot",
      "group",
      path,
      workIds.length ? workIds[0] : "work"
    )
}

beforeEach(async () => {
  vi.resetAllMocks()
  fixture.root = await realpath(await mkdtemp(join(tmpdir(), "bot-im-work-export-")))
  groupDirectory = join(fixture.root, "bots", "workspaces", "mock-group")
  taskDirectory = join(fixture.root, "selected-project")
  destination = join(fixture.root, "downloaded.xlsx")
  await mkdir(groupDirectory, { recursive: true })
  await mkdir(taskDirectory)
  const original = join(taskDirectory, "报告.xlsx")
  await writeFile(original, contents)
  snapshot = (await snapshotBotDeliveryFile(taskDirectory, original, new AbortController().signal))
    .attachmentPath
  // The card must export the delivered bytes, not a subsequently edited original.
  await writeFile(original, "edited after delivery")
  work = {
    id: "work",
    botId: "bot",
    source: { transport: "im", bindingId: "group" },
    workspace: { kind: "directory", path: taskDirectory }
  }
  fixture.getBot.mockImplementation((id: string) => ({ id }))
  fixture.getWork.mockImplementation((botId: string, id: string) => {
    if (id !== work.id || botId !== work.botId) throw Error("工作不属于当前 Bot")
    return work
  })
  fixture.imGateway.binding.mockImplementation((id: string) =>
    id === "group" ? { binding: { botId: "bot", kind: "group", state: "active" } } : undefined
  )
  fixture.save.mockResolvedValue({ canceled: false, filePath: destination })
})
afterEach(async () => {
  revokeExternalFileReadGrantsForThread(target.threadId)
  await rm(fixture.root, { recursive: true, force: true })
})

const target = { botId: "bot", bindingId: "group", bindingVersion: 2, threadId: "room" }
function groupFiles() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  registerBotFileHandlers(
    { handle: (name, handler) => handlers.set(name, handler) } as unknown as IpcMain,
    () => fixture as unknown as LocalBotHost
  )
  const frame = {}
  const event = { senderFrame: frame, sender: { id: 2, mainFrame: frame, once: vi.fn() } }
  fixture.imFileWorkspace.mockReturnValue({ workspaceId: "mock-group", conversationId: "room" })
  fixture.getThreadCore.mockReturnValue({ metadata: JSON.stringify({
    botId: "bot", botHostId: "local", workspacePath: groupDirectory
  }) })
  return async (action: string, arg?: unknown) =>
    handlers.get("bots:im:files:" + action)!(event, "local", target, arg)
}

it("lists only the pinned group, rejects a foreign cursor and rechecks the binding after a scan", async () => {
  const invoke = groupFiles()
  const open = vi.mocked(openWorkspaceFileScan), read = vi.mocked(readWorkspaceFileScanPage)
  open.mockResolvedValue({ scanId: "scan" } as Awaited<ReturnType<typeof openWorkspaceFileScan>>)
  const page = { files: [{path:"/本群.md",is_dir:false}], done: true, workspacePath: groupDirectory }
  read.mockResolvedValue(page as Awaited<ReturnType<typeof readWorkspaceFileScanPage>>)
  expect(await invoke("list")).toMatchObject({files:page.files})
  expect(open).toHaveBeenCalledWith(2,groupDirectory)
  read.mockResolvedValueOnce({ ...page, workspacePath: taskDirectory } as Awaited<ReturnType<typeof readWorkspaceFileScanPage>>)
  await expect(invoke("list", Buffer.from(JSON.stringify({scanId:"foreign"})).toString("base64url"))).rejects.toThrow(/分页/)
  read.mockImplementationOnce(async () => {
    fixture.imFileWorkspace.mockImplementation(() => {throw Error("已解绑")})
    return page as Awaited<ReturnType<typeof readWorkspaceFileScanPage>>
  })
  await expect(invoke("list")).rejects.toThrow(/已解绑/)
})

it("imports into this group without publishing, and rechecks the binding after the picker", async () => {
  const invoke = groupFiles()
  const path = join(fixture.root, "群内资料.md")
  await writeFile(path, contents)
  fixture.open.mockResolvedValue({ canceled: false, filePaths: [path] })
  const [fileId] = await invoke("import") as string[]
  expect(fileId).toMatch(/^shared\/.+\/群内资料\.md$/)
  expect(await readFile(join(groupDirectory, fileId))).toEqual(contents)
  expect(fixture.sendImGroupFile).not.toHaveBeenCalled()
  fixture.open.mockImplementationOnce(async () => {
    fixture.imFileWorkspace.mockImplementation(() => { throw Error("已解绑") })
    return { canceled: false, filePaths: [path] }
  })
  await expect(invoke("import")).rejects.toThrow(/已解绑/)
})

it("sends the original group delivery and refuses a substituted snapshot, a private receipt and an edited card", async () => {
  const invoke = groupFiles()
  const name = "测试文档.md", filePath = join(groupDirectory,name)
  await writeFile(filePath,contents)
  const file = { name, filePath, ...await snapshotBotDeliveryFile(groupDirectory,filePath,new AbortController().signal) }
  await writeFile(filePath,"edited")
  const card = { kind:"delivery",assistantMessageId:"message",callId:"call",fileIndex:0 }
  fixture.getThreadMessagesByIds.mockReturnValue([{role:"assistant", tool_calls:[{id:"call",name:"bot_deliver_files"}]}])
  const receipt = (attachmentPath: string) => [{role:"tool",tool_call_id:"call",name:"bot_deliver_files",
    content:JSON.stringify({kind:"bot-file-delivery",files:[{...file,attachmentPath}]})}]
  fixture.getThreadMessagesAfterAnyId.mockReturnValue(receipt(file.attachmentPath))
  await invoke("send",card)
  expect(fixture.sendImGroupFile).toHaveBeenCalledWith(target,file)
  expect(await readFile(file.attachmentPath)).toEqual(contents)
  fixture.getThreadMessagesAfterAnyId.mockReturnValueOnce(receipt(snapshot))
  await expect(invoke("send",card)).rejects.toThrow()
  await expect(invoke("send",{ ...card,fileIndex:1 })).rejects.toThrow()
  await writeFile(file.attachmentPath, Buffer.alloc(contents.length))
  await expect(invoke("send",card)).rejects.toThrow()
  fixture.getThreadCore.mockReturnValue({metadata:JSON.stringify({botId:"bot",botHostId:"local",workspacePath:taskDirectory})})
  await expect(invoke("send",card)).rejects.toThrow()
  expect(fixture.sendImGroupFile).toHaveBeenCalledTimes(1)
})

it("binds each group preview to its own file, window and thread lifetime", async () => {
  const invoke = groupFiles()
  const first = join(groupDirectory, "first.md"), second = join(groupDirectory, "second.md")
  await writeFile(first, "first")
  await writeFile(second, "second")
  const { grant } = await invoke("preview", "first.md") as { grant: string }
  await invoke("preview", "second.md")
  expect(await resolveExternalFileReadGrant(grant, 2, first)).toMatchObject({filePath: first})
  expect(await resolveExternalFileReadGrant(grant, 2, second)).toHaveProperty("error")
  expect(await resolveExternalFileReadGrant(grant, 2, snapshot)).toHaveProperty("error")
  expect(await resolveExternalFileReadGrant(grant, 3, first)).toHaveProperty("error")
  revokeExternalFileReadGrantsForThread(target.threadId)
  expect(await resolveExternalFileReadGrant(grant, 2, first)).toHaveProperty("error")
})

it("limits library preview, export and send to visible files in this group and snapshots before delivery", async () => {
  const invoke = groupFiles(), name = "notes.md"
  const path = join(groupDirectory,name)
  await writeFile(path,contents)
  const version = {size:contents.length,modifiedAt:(await stat(path)).mtime.toISOString()}
  const item = {kind:"library",fileId:name,...version}
  expect(await invoke("preview",name)).toMatchObject({filePath:path,grant:expect.any(String)})
  await invoke("send",item)
  const retained = fixture.sendImGroupFile.mock.calls[0][1]
  expect(retained.attachmentPath).toContain(".bot-deliveries")
  expect(await readFile(retained.attachmentPath)).toEqual(contents)
  await invoke("export",name)
  expect(await readFile(destination)).toEqual(contents)
  await writeFile(path,"changed")
  await expect(invoke("send",item)).rejects.toThrow()
  await symlink(taskDirectory,join(groupDirectory,"private"),"junction")
  await link(join(taskDirectory, "报告.xlsx"), join(groupDirectory, "linked.xlsx"))
  for(const fileId of ["../private.md", "/tmp/file.md", ".bot-deliveries/key/foo", "private/报告.xlsx", "linked.xlsx"]) {
    await expect(invoke("preview",fileId)).rejects.toThrow()
    await expect(invoke("export",fileId)).rejects.toThrow()
    await expect(invoke("send",{...item,fileId})).rejects.toThrow()
  }
  expect(fixture.sendImGroupFile).toHaveBeenCalledTimes(1)
})

it.each(["directory", "project"])(
  "downloads retained task bytes from a pinned %s workspace",
  async (kind) => {
    work.workspace = {
      kind,
      path: taskDirectory,
      ...(kind === "project" ? { projectId: "p", projectName: "Project" } : {})
    }
    const download = register()
    // This was the old group-card route: the selected directory lies outside the group root.
    await expect(download(snapshot, undefined)).rejects.toThrow("工作目录")
    expect(fixture.save).not.toHaveBeenCalled()
    await expect(download(snapshot)).resolves.toBe(true)
    expect(await readFile(destination)).toEqual(contents)
    expect(fixture.getWork).toHaveBeenCalledWith("bot", "work")
    expect(fixture.save).toHaveBeenCalledExactlyOnceWith(
      {},
      expect.objectContaining({ defaultPath: "报告.xlsx" })
    )
  }
)

it("retains the scoped group default for legacy work and allows local downloads after revocation", async () => {
  work.workspace = undefined
  fixture.imGateway.binding.mockReturnValue({
    binding: { botId: "bot", kind: "group", state: "revoked" }
  })
  const path = join(groupDirectory, "legacy.txt")
  await writeFile(path, contents)
  await expect(register()(path)).resolves.toBe(true)
  expect(await readFile(destination)).toEqual(contents)
})

it.each(["bot", "group", "private", "mock", "missing"] as const)(
  "rejects a task with the wrong %s ownership before opening the save dialog",
  async (mismatch) => {
    if (mismatch === "bot") work.botId = "other"
    if (mismatch === "group") work.source!.bindingId = "other-group"
    if (mismatch === "private") work.source = undefined
    if (mismatch === "mock") work.source!.transport = "mock"
    if (mismatch === "missing") work.id = "different-work"
    await expect(register()(snapshot)).rejects.toThrow()
    expect(fixture.save).not.toHaveBeenCalled()
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" })
  }
)

it.each(["group", "bot", "directory", "deleted"] as const)(
  "rechecks %s after the native save dialog and never copies stale-authority bytes",
  async (change) => {
    fixture.save.mockImplementation(async () => {
      if (change === "group") work.source!.bindingId = "different-group"
      if (change === "bot")
        fixture.imGateway.binding.mockReturnValue({ binding: { botId: "other", kind: "group" } })
      if (change === "directory") work.workspace!.path = groupDirectory
      if (change === "deleted")
        fixture.getWork.mockImplementation(() => {
          throw Error("Task deleted")
        })
      return { canceled: false, filePath: destination }
    })
    await expect(register()(snapshot)).rejects.toThrow()
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" })
  }
)

it("keeps containment checks for absolute paths and symlinks outside the task directory", async () => {
  const outside = join(fixture.root, "private.txt"),
    link = join(taskDirectory, "linked.txt")
  await writeFile(outside, "other conversation")
  await symlink(outside, link)
  const download = register()
  for (const path of [outside, link]) await expect(download(path)).rejects.toThrow("工作目录")
  expect(fixture.save).not.toHaveBeenCalled()
})

it("does not copy a task attachment when the save dialog is cancelled", async () => {
  fixture.save.mockResolvedValue({ canceled: true })
  await expect(register()(snapshot)).resolves.toBe(false)
  await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" })
})
