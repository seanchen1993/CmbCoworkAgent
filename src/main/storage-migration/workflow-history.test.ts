import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  createWorkflowRunStore,
  loadWorkflowRunAsync,
  markWorkflowRunNotified,
  runFilePath,
  sha256Hex
} from "../agent/workflow/run-store"
import type { PersistedWorkflowRun } from "../agent/workflow/types"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"
import { validateWorkflowHistory } from "./workflow-history"

const runId = "wf_abc123"
const threadId = "thread_1"
const name = "projects/project/thread-1/workflows/" + runId + ".json"
const script = "export default async () => null"
let temp: string
let source: string

function finished(): PersistedWorkflowRun {
  return {
    version: 1,
    runId,
    threadId,
    workflowName: "产品需求评审",
    script,
    scriptSha256: sha256Hex(script),
    status: "completed",
    notificationDelivered: true,
    phases: [],
    currentPhase: null,
    agents: [],
    journal: [],
    logs: ["已读取 " + source],
    result: { summary: "评审完成", original: source },
    stats: { agentsTotal: 0, agentsCached: 0, agentsFailed: 0, outputTokens: 0, durationMs: 1 },
    startedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:01Z"
  }
}

beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-workflow-history-")))
  source = join(temp, "source")
  vi.stubEnv("CMB_COWORK_AGENT_HOME", source)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(temp, { recursive: true, force: true })
})

async function validateFixture(file: string, state: unknown): Promise<void> {
  const path = join(temp, file)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(state))
  await validateWorkflowHistory(temp, file, source, (text) =>
    text.replace(/\\+/g, "/").includes(source.replace(/\\/g, "/"))
  )
}

it("loads a delivered workflow and its original evidence after retiring the source", async () => {
  const target = join(temp, "published")
  const workspace = join(source, "project-workspaces", "product")
  await mkdir(workspace, { recursive: true })
  const db = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
  db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
  db.close()
  const initial = finished()
  const store = createWorkflowRunStore({
    workspacePath: workspace,
    threadId,
    initial: { ...initial, status: "running", notificationDelivered: false }
  })
  expect(await store.whenInitialPersisted).toBe(true)
  store.upsertAgent({
    index: 0,
    label: "需求",
    phase: null,
    status: "completed",
    outputTokens: 12,
    promptPreview: "读 " + workspace,
    resultPreview: "已查看 " + workspace
  })
  store.update((run) => {
    run.status = "completed"
  })
  expect(await store.flush()).toBe(true)
  expect(await markWorkflowRunNotified(workspace, threadId, runId)).toBe(true)
  const oldFile = runFilePath(workspace, threadId, runId)
  const original = await readFile(oldFile)
  const tree = await scanStorageTree(source)
  await cp(source, target, { recursive: true })
  await validateDataFiles(source, target, target, tree)
  await rename(source, source + "-offline")
  vi.stubEnv("CMB_COWORK_AGENT_HOME", target)
  const newWorkspace = join(target, "project-workspaces", "product")
  const migrated = await loadWorkflowRunAsync(newWorkspace, threadId, runId)
  expect(migrated).toMatchObject({
    logs: initial.logs,
    notificationDelivered: true,
    result: initial.result,
    agents: [{ resultPreview: "已查看 " + workspace }]
  })
  const newFile = runFilePath(newWorkspace, threadId, runId)
  expect(await readFile(newFile)).toEqual(original)
  expect(await readFile(newFile + ".bak")).toEqual(original)
})

it.each(["failed", "canceled", "cancelled"])(
  "retains legacy %s history without worktrees",
  async (status) => {
    const file =
      "project-workspaces/product/.cmbdevclaw/workflows/" + threadId + "/" + runId + ".json.bak"
    const record = { ...finished(), status }
    await validateFixture(file, record)
    expect(JSON.parse(await readFile(join(temp, file), "utf8"))).toEqual(record)
  }
)

it.each([
  [{ status: "running" }, "尚未结束"],
  [{ notificationDelivered: false }, "待送达通知"],
  [{ notificationDelivered: undefined }, "待送达通知"],
  [{ status: "paused" }, "无法验证"],
  [{ version: 2 }, "无法验证"],
  [{ threadId: "another-thread" }, "无法验证"],
  [{ worktrees: [{ status: "merged", runId, threadId }] }, "工作树"],
  [{ worktrees: [{ status: "ready" }] }, "工作树"],
  [{ worktrees: [{ status: "merged", cleanupPending: true }] }, "工作树"]
] as const)("retains recovery protection for %j", async (fields, message) => {
  await expect(validateFixture(name, { ...finished(), ...fields })).rejects.toThrow(message)
})

it("keeps scripts, arguments, worktree ownership and unknown grants fail-closed", async () => {
  const record = finished()
  const worktree = {
    id: "done",
    runId,
    threadId,
    status: "merged",
    cleanupPending: false,
    dirty: false,
    branch: "cmbcowork/wf/abc/done",
    sourceBranch: "main",
    baseCommit: "a".repeat(40),
    directory: join(temp, "done"),
    workspaceDirectory: join(temp, "done"),
    gitRoot: temp,
    sourceRoot: temp,
    sourceRelativePath: ".",
    commonDir: join(temp, ".git"),
    updatedAt: record.updatedAt
  }
  await validateFixture(name, {
    ...record,
    worktrees: [{ ...worktree, error: "earlier: " + source }]
  })
  for (const fields of [
    { script: "// " + source },
    { args: { workspacePath: source } },
    { journal: [{ index: 0, hash: "sample", result: source }] },
    { permissionGrant: { directory: source } },
    {
      worktrees: [{ ...worktree, commonDir: source }]
    },
    { agents: [{ status: "completed", toolStreamKey: source }] }
  ]) {
    await expect(validateFixture(name + ".bak", { ...record, ...fields })).rejects.toThrow(
      "引用旧数据目录"
    )
  }
  await expect(validateFixture(name.replace("/workflows/", "/workflow/"), record)).rejects.toThrow(
    "归属"
  )
})

it("leaves an unrelated reference-free state under its existing recovery policy", async () => {
  await validateFixture(name, { version: 2, state: "future", notes: "unrelated" })
})

it.each([".journal", ".workflow.js"])(
  "protects canonical %s resume input across read chunks",
  async (ext) => {
    const file = name.replace(/\.json$/, ext)
    await expect(validateFixture(file, ["a".repeat(64 * 1024 - 6) + source])).rejects.toThrow(file)
    await validateFixture(file, ["unrelated cached result"])
  }
)
