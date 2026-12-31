import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { filterTaskSubagentTools } from "../agent/runtime-tool-catalog"
import { createBotImageViewer } from "./view-image"

const stage = vi.hoisted(() => ({
  release: vi.fn(async () => {}),
  publish: vi.fn(async (_thread: string, name: string) => ({ image: { id: name }, filename: name }))
}))
vi.mock("../chat-images", () => ({
  holdBotImageStage: () => stage.release,
  stageChatImage: stage.publish,
  getChatImageSize: () => 100
}))

let root: string, workspace: string
beforeEach(async () => {
  vi.clearAllMocks()
  root = await realpath(await mkdtemp(join(tmpdir(), "view-image-")))
  workspace = join(root, "workspace")
  await mkdir(workspace)
})
afterEach(() => rm(root, { recursive: true, force: true }))

function fixture(maxImages = 3) {
  const controller = new AbortController()
  const previous = vi.fn(() => [{ id: "old", filename: "same.png", slot: 0 }])
  const releases = new Set<() => Promise<void>>()
  const validate = vi.fn(() => controller.signal.throwIfAborted())
  const options = { signal: controller.signal, threadId: "thread", workspace, previous, releases, validate,
    submitted: () => undefined }
  const viewer = createBotImageViewer(options)
  const tool = viewer.createTool({ maxImages })
  const run = async (args: Record<string, unknown>) => {
    const result = await tool.invoke({ type: "tool_call", id: "call", name: tool.name, args })
    return JSON.parse(String(result.content))
  }
  return { viewer, tool, run, previous, releases, validate, controller }
}

it("shares one lazy selection with the legacy lookup and never propagates it to a subagent or another turn", async () => {
  const { viewer, tool, run, previous } = fixture()
  expect(filterTaskSubagentTools([tool])).toEqual([])
  expect(viewer.requestedImages()).toEqual([])
  expect(previous).not.toHaveBeenCalled()
  expect(await run({ source: "previous" })).toMatchObject({ available: true, source: "previous_input", count: 1 })
  expect(viewer.requestPrevious?.()).toBe(1)
  expect(viewer.requestedImages()).toHaveLength(1)
  expect(fixture().viewer.requestedImages()).toEqual([])
})

it("only stages authorized files and shares the request limit across sources", async () => {
  const { viewer, run, releases, previous } = fixture(1)
  await writeFile(join(workspace, "same.png"), "fixture")
  expect(await run({ source: "workspace", path: "same.png" })).toMatchObject({ available: true, source: "workspace", count: 1 })
  expect(previous).not.toHaveBeenCalled()
  expect(releases.size).toBe(1)
  expect((await run({})).available).toBe(false)
  expect(viewer.requestedImages().map(ref => ref.id)).toEqual(["same.png"])
})

it("does not fall back to a chat image on a bad file, revoked grant, or conflicting arguments", async () => {
  const { run, previous, validate, viewer, controller } = fixture()
  await mkdir(join(workspace, ".bot-deliveries"))
  await writeFile(join(workspace, ".bot-deliveries", "raw.png"), "private")
  await writeFile(join(root, "same.png"), "outside")
  await link(join(root, "same.png"), join(workspace, "hard.png"))
  if (process.platform !== "win32") await symlink(join(root, "same.png"), join(workspace, "link.png"))
  for (const path of ["same.png", "../same.png", join(root, "same.png"), "link.png", "hard.png", ".bot-deliveries/raw.png"])
    expect((await run({ path })).available).toBe(false)
  expect((await run({ source: "previous", path: "same.png" })).available).toBe(false)
  expect((await run({ source: "workspace" })).available).toBe(false)
  validate.mockImplementationOnce(() => { throw new Error("revoked") })
  expect((await run({})).available).toBe(false)
  expect(previous).not.toHaveBeenCalled()
  expect(stage.publish).not.toHaveBeenCalled()
  expect(viewer.requestedImages()).toEqual([])
  controller.abort()
  await expect(run({})).rejects.toThrow()
})
