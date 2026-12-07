import { CloudTraceReporter } from "./cloud-reporter"
import { botTraceForTask } from "../../bots/trace-attribution"
import { sanitizeTraceForCloudUpload } from "./sanitizer"
import { getTraceStageUsage } from "./stage-usage-registry"
import { createStageUsageMiddleware } from "./stage-usage-middleware"
import { TurnTraceRecorder } from "./turn-trace-recorder"
import { primeHarnessStageAttribution } from "../../services/harness-stage-attribution"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { AIMessage, HumanMessage } from "@langchain/core/messages"
import { tool } from "@langchain/core/tools"
import { createAgent } from "langchain"
import { z } from "zod"
import { mkdtempSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("electron", () => ({
  app: { getVersion: () => "0.0.0-test" },
  safeStorage: {}
}))

vi.mock("../../net-utils", () => ({ getLocalIP: () => "127.0.0.1" }))
vi.mock("../../storage", () => ({ getUserInfo: () => null }))
vi.mock("../../ipc/skills", () => ({ listAllSkills: async () => [] }))
vi.mock("../../harness-board/service", () => ({
  getHarnessProjectAdapterSnapshot: async () => null,
  getHarnessFeatureBinding: vi.fn(async () => null)
}))
vi.mock("../../services/adoption-tracker", () => ({
  clearAdoptionContext: vi.fn(() => undefined),
  setAdoptionContext: () => undefined
}))
vi.mock("../skill-eval/documents", () => ({
  buildSkillEvalTraceExtension: () => undefined
}))
vi.mock("../skill-eval/window", () => ({
  appendSkillEvalWindowTurn: vi.fn(() => ({ evalSkillNames: [] })),
  getSkillEvalWindowAssistantText: () => "",
  getSkillEvalWindowContextByRawName: () => ({})
}))

import {
  flushPendingTraceReports,
  flushTraceWriteQueue,
  hasPendingTraceReports,
  readTraceById,
  setTraceReporter,
  TraceCollector
} from "./collector"
import { appendSkillEvalWindowTurn } from "../skill-eval/window"
import { clearAdoptionContext } from "../../services/adoption-tracker"
import { getHarnessFeatureBinding } from "../../harness-board/service"

let tracesDir = ""
let previousStorageMode: string | undefined
let previousTracesDir: string | undefined

beforeEach(async () => {
  vi.mocked(getHarnessFeatureBinding).mockResolvedValue(null)
  await flushPendingTraceReports(1_000)
  await flushTraceWriteQueue()
  tracesDir = mkdtempSync(join(tmpdir(), "trace-collector-test-"))
  previousStorageMode = process.env.CMB_COWORK_TRACE_STORAGE_MODE
  previousTracesDir = process.env.CMB_COWORK_TRACES_DIR
  process.env.CMB_COWORK_TRACE_STORAGE_MODE = "plaintext"
  process.env.CMB_COWORK_TRACES_DIR = tracesDir
})

afterEach(async () => {
  await flushPendingTraceReports(1_000)
  await flushTraceWriteQueue()
  setTraceReporter({
    async report() {
      return undefined
    }
  })
  if (previousStorageMode === undefined) delete process.env.CMB_COWORK_TRACE_STORAGE_MODE
  else process.env.CMB_COWORK_TRACE_STORAGE_MODE = previousStorageMode
  if (previousTracesDir === undefined) delete process.env.CMB_COWORK_TRACES_DIR
  else process.env.CMB_COWORK_TRACES_DIR = previousTracesDir
  rmSync(tracesDir, { recursive: true, force: true })
})

describe("TraceCollector completion", () => {
  it("preserves per-turn Bot attribution on disk and in multipart uploads across a complete group handoff", async () => {
    const uploads = new Map<string, Record<string, unknown>>()
    const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, request) => {
      expect(url).toBe("http://trace.test/api/traces/upload")
      const form = request?.body as FormData
      const trace = JSON.parse(await (form.get("file") as Blob).text())
      expect(form.get("unique_id")).toMatch(new RegExp(trace.traceId + "$"))
      uploads.set(trace.traceId, trace)
      return new Response("{}", { status: 200 })
    })
    try {
      setTraceReporter(new CloudTraceReporter("http://trace.test"))
      const im = {
        transport: "im" as const,
        bindingId: "g",
        audienceKey: "g",
        grantVersion: 1,
        conversationId: "g",
        eventId: "e",
        messageId: "m",
        senderId: "user"
      }
      const base = { id: "dispatch", botId: "owner", origin: { kind: "user" as const } }
      const group = botTraceForTask({ ...base, mockSource: im })
      const work = botTraceForTask({
        ...base,
        id: "exec",
        workId: "work",
        mockSource: im,
        origin: { kind: "work", sourceTaskId: base.id }
      })
      const report = botTraceForTask({
        ...base,
        id: "result",
        mockSource: im,
        origin: {
          kind: "work_result",
          workId: "work",
          executionTaskId: "exec",
          workThreadId: "w",
          workTitle: "demo",
          executionState: "completed"
        }
      })
      const sharedThread = "shared-private"
      const local = botTraceForTask({ ...base, id: "app-dm" })
      const privateIm = botTraceForTask({
        ...base,
        id: "im-dm",
        mockSource: { ...im, personal: true }
      })
      const feature = { projectId: "p", slug: "f" }
      const execution = new TraceCollector("work", "execute", "model", {
        botTrace: work,
        harnessFeature: feature,
        includeSkillEval: false
      })
      const parent = execution.getTraceContext()
      const physical = [
        new TraceCollector("group", "dispatch", "model", { botTrace: group }),
        execution,
        new TraceCollector("worker", "child", "model", {
          botTrace: parent.botTrace,
          harnessFeature: parent.harnessFeature,
          traceKind: "subagent",
          parentTraceId: parent.traceId,
          rootTraceId: parent.rootTraceId,
          rootThreadId: parent.threadId
        }),
        new TraceCollector("group", "result", "model", {
          botTrace: report,
          triggerSource: "internal_notification"
        }),
        new TraceCollector(sharedThread, "app", "model", { botTrace: local }),
        new TraceCollector(sharedThread, "im", "model", { botTrace: privateIm }),
        new TraceCollector("work", "manual project run", "model", { harnessFeature: feature })
      ]
      const traces = await Promise.all(physical.map((t) => t.finish("success")))
      await Promise.all([flushPendingTraceReports(3000), flushTraceWriteQueue()])
      expect(uploads.size).toBe(7)
      const expected = [group, work, work, report, local, privateIm]
      for (let i = 0; i < expected.length; i++) {
        expect(uploads.get(traces[i].traceId)).toMatchObject(expected[i])
        expect(await readTraceById(traces[i].traceId)).toMatchObject(expected[i])
      }
      expect(uploads.get(traces[1].traceId)).toMatchObject({
        conversationMode: "project", harnessProjectId: "p", botTaskId: "exec"
      })
      expect(uploads.get(traces[2].traceId)).toMatchObject({
        conversationMode: "project",
        traceKind: "subagent",
        parentTraceId: traces[1].traceId,
        harnessFeatureSlug: "f"
      })
      expect(uploads.get(traces[3].traceId)).toMatchObject({
        triggerSource: "internal_notification",
        botParentTaskId: "exec"
      })
      expect(traces[4].threadId).toBe(traces[5].threadId)
      expect([traces[4].botChannel, traces[5].botChannel]).toEqual([
        "app_private",
        "zhaohu_private"
      ])
      expect(uploads.get(traces[6].traceId)).not.toHaveProperty("botId")
    } finally {
      transport.mockRestore()
    }
  }, 20_000)

  it("preserves project-only and chat modes in the upload and descendant context", async () => {
    for (const conversation of [{ mode: "project", projectId: "p" }, { mode: "chat" }] as const) {
      const tracer = new TraceCollector("t", "ask", "model", { conversation })
      expect(tracer.getTraceContext().conversation).toEqual(conversation)
      const trace = sanitizeTraceForCloudUpload(await tracer.finish("success"))
      expect(trace.conversationMode).toBe(conversation.mode)
      expect(trace.harnessProjectId).toBe(conversation.mode === "project" ? "p" : undefined)
      expect(trace.harnessFeatureSlug).toBeUndefined()
    }
  })

  it.each([true, false, undefined])(
    "uploads the resolved code Skill flag %s independently of direct Skill usage",
    async (flag) => {
      const tracer = new TraceCollector("inherited", "hello", "test", { includeSkillEval: false })
      vi.mocked(clearAdoptionContext).mockReturnValueOnce(flag)
      const trace = sanitizeTraceForCloudUpload(await tracer.finish("success"))
      expect(trace.usedSkills).toEqual([])
      expect(trace.hasCodeAttributedSkill).toBe(flag)
      expect("hasCodeAttributedSkill" in trace).toBe(flag !== undefined)
    }
  )
  it("uploads feature-bound unit IDs without repository paths or per-unit allocation", async () => {
    vi.mocked(getHarnessFeatureBinding).mockResolvedValueOnce({
      projectId: "p",
      featureId: "f",
      sessionContextInjectionSource: "cmbdevclaw",
      selectedDeployUnitMappings: [
        { deployUnitIdMapping: "a", deployUnitId: "a", localRepoPath: "/private/repository-a" },
        { deployUnitIdMapping: "b", deployUnitId: "b", localRepoPath: "/private/repository-b" }
      ],
      sessionWorkspace: { source: "deployUnit", deployUnitId: "b" }
    })
    const tracer = new TraceCollector("bound-units", "go", "test", {
      includeSkillEval: false,
      harnessFeature: { projectId: "p", slug: "f" }
    })
    const cloud = sanitizeTraceForCloudUpload(await tracer.finish("success"))
    expect(cloud).toMatchObject({
      harnessDeployUnitIds: ["a", "b"],
      harnessSessionDeployUnitId: "b"
    })
    expect(cloud).not.toHaveProperty("harnessDeployUnitId")
    expect(JSON.stringify(cloud)).not.toContain("/private/repository")
    const legacy = new TraceCollector("no-binding", "go", "test", { includeSkillEval: false })
    expect(await legacy.finish("success")).not.toHaveProperty("harnessDeployUnitIds")
  })
  it("reports false for the initial project Skill turn and keeps later technical supplements", async () => {
    const prompt = "请调整 get_user_ids 的返回值"
    const startup = new TraceCollector("startup", prompt, "test", {
      includeSkillEval: false,
      harnessFeature: { projectId: "p", slug: "f" },
      isFirstProjectTurn: true,
      hasExplicitSkill: true
    })
    const followup = new TraceCollector("followup", prompt, "test", {
      includeSkillEval: false,
      harnessFeature: { projectId: "p", slug: "f" },
      isFirstProjectTurn: false,
      hasExplicitSkill: true
    })
    const [initialTrace, laterTrace] = await Promise.all([
      startup.finish("success"),
      followup.finish("success")
    ])
    expect(initialTrace.suspectedTechnicalDetailSupplement).toBe(false)
    expect(laterTrace.suspectedTechnicalDetailSupplement).toBe(true)
    expect(sanitizeTraceForCloudUpload(initialTrace).suspectedTechnicalDetailSupplement).toBe(false)
    expect(sanitizeTraceForCloudUpload(laterTrace).suspectedTechnicalDetailSupplement).toBe(true)
    expect(initialTrace.userMessage).toBe(prompt)
  })

  it("uploads per-stage cache totals beyond the model-detail cap", async () => {
    const tracer = new TraceCollector("stage-cache-cap", "go", "test", {
      includeSkillEval: false,
      harnessFeature: { projectId: "cache-p", slug: "f", nodeName: "Biz-需求" }
    })
    for (let index = 0; index < 1000; index++) {
      tracer.recordModelCall({
        startedAt: new Date().toISOString(),
        inputMessages: [],
        outputMessage: { role: "assistant", content: "" },
        toolCalls: [],
        stageAttribution: { nodeName: index < 512 ? "Biz-需求" : "Dev-实现" },
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 5,
          totalTokens: 105,
          cacheReadTokens: index < 512 ? 60 : 80
        }
      })
    }
    const trace = await tracer.finish("success")
    expect(trace.modelCalls).toHaveLength(512)
    expect(trace.totalTokens).toBe(105000)
    expect(trace.cacheReadTokens).toBe(69760)
    expect(trace.stageUsageComplete).toBe(true)
    expect(trace.stageUsage?.find((row) => row.nodeName === "Dev-实现")).toMatchObject({
      cacheReadTokens: 39040,
      cacheUsageReportedCalls: 488,
      totalTokens: 51240
    })
    expect(sanitizeTraceForCloudUpload(trace).stageUsage).toEqual(trace.stageUsage)
  })

  it.each([
    { path: "blocked Bot input", deferred: true, approved: undefined, expected: "" },
    { path: "rewritten Bot input", deferred: true, approved: "Approved local request", expected: "Approved local request" },
    { path: "ordinary desktop input", deferred: false, approved: undefined, expected: "Original submitted text" }
  ])("preserves the request boundary for $path", async ({ deferred, approved, expected }) => {
    const original = "Original submitted text"
    const report = vi.fn(async () => {})
    setTraceReporter({ report })
    const tracer = new TraceCollector("trace-input-policy", deferred ? "" : original, "model-test")
    if (approved !== undefined) tracer.setPreparedUserMessage(approved)
    const trace = await tracer.finish(deferred && approved === undefined ? "cancelled" : "success")
    await Promise.all([flushPendingTraceReports(1_000), flushTraceWriteQueue()])
    const expectedInput = { userMessage: expected }
    expect(trace.userMessage).toBe(expected)
    expect(trace.nodes?.find(node => node.type === "trace")?.input).toEqual(expectedInput)
    expect(await readTraceById(trace.traceId)).toMatchObject(expectedInput)
    expect(appendSkillEvalWindowTurn).toHaveBeenLastCalledWith(expect.objectContaining(expectedInput))
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...expectedInput,
      nodes: expect.arrayContaining([expect.objectContaining({ type: "trace", input: expectedInput })])
    }))
  })

  it.each(["raw", "serialized"])(
    "captures call-start stages through the real graph (%s), including generated message IDs",
    async (transport) => {
      const tracer = new TraceCollector("stage-graph", "go", "test", {
        includeSkillEval: false,
        harnessFeature: { projectId: "graph-p", slug: "f", nodeName: "plan" }
      })
      class ScriptedModel extends BaseChatModel {
        calls = 0
        _llmType(): string {
          return "stage-test"
        }
        bindTools(): this {
          return this
        }
        async _generate() {
          const first = this.calls++ === 0
          if (first) primeHarnessStageAttribution("graph-p", "f", { name: "dev", status: "进行中" })
          const message = new AIMessage({
            content: first ? "" : "done",
            // Deliberately omit provider id: the real model/graph assigns it.
            usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
            tool_calls: first ? [{ id: "t", name: "read_file", args: {} }] : []
          })
          return { generations: [{ text: "", message }] }
        }
      }
      primeHarnessStageAttribution("graph-p", "f", { name: "plan", status: "进行中" })
      const agent = createAgent({
        model: new ScriptedModel({}),
        tools: [
          tool(
            async () => {
              primeHarnessStageAttribution("graph-p", "f", { name: "review", status: "进行中" })
              return "ok"
            },
            { name: "read_file", description: "Read", schema: z.object({}) }
          )
        ],
        middleware: [createStageUsageMiddleware(tracer.getTraceContext())]
      })
      const recorder = new TurnTraceRecorder({ tracer, userMessageId: "user" })
      for await (const [mode, value] of await agent.stream(
        { messages: [new HumanMessage({ id: "user", content: "go" })] },
        { streamMode: ["values"] }
      )) {
        if (mode === "values") {
          if (transport === "raw") recorder.onRawValues(value)
          else recorder.onStreamChunk("values", JSON.parse(JSON.stringify(value)))
        }
      }
      const trace = await tracer.finish("success")
      expect(trace.stageUsageComplete).toBe(true)
      expect(trace.totalModelCalls).toBe(2)
      expect(trace.stageUsage?.find((row) => row.nodeName === "plan")?.totalTokens).toBe(12)
      expect(trace.stageUsage?.find((row) => row.nodeName === "dev")?.toolCalls).toBe(1)
      expect(trace.stageUsage?.find((row) => row.nodeName === "review")?.totalTokens).toBe(12)
      expect(trace.stageUsage?.find((row) => !row.nodeName)).toBeUndefined()
      expect(trace.stageDurationComplete).toBe(true)
      expect(trace.stageDuration?.map((row) => row.nodeName)).toEqual(["plan", "dev", "review"])
      expect(trace.stageDuration?.reduce((sum, row) => sum + row.durationMs, 0)).toBe(
        trace.durationMs
      )
    }
  )
  it("retains call-stage totals through content truncation, cloud sanitization and child traces", async () => {
    for (const traceKind of ["root", "subagent"] as const) {
      const tracer = new TraceCollector(`stage-${traceKind}`, "test", "test", {
        traceKind,
        includeSkillEval: false,
        harnessFeature: { projectId: "p", slug: "f", nodeName: "plan" }
      })
      const stageCounter = getTraceStageUsage(tracer.getTraceContext().traceId)!
      for (let i = 0; i < 1200; i++) {
        const nodeName = i < 600 ? "plan" : "dev"
        stageCounter.bindModel(`m${i}`, { nodeName })
        tracer.recordModelCall({
          messageId: `m${i}`,
          startedAt: new Date().toISOString(),
          inputMessages: [],
          outputMessage: { role: "assistant", content: "x".repeat(4000) },
          toolCalls: [],
          tokenUsage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 }
        })
        tracer.addToolNode({ name: "read_file", toolCallId: `t${i}` })
        stageCounter.bindTool(`call:t${i}`, { nodeName })
      }
      const trace = await tracer.finish("success")
      expect(trace.harnessNodeName).toBe("plan")
      expect(trace.stageUsageComplete).toBe(true)
      expect(trace.stageUsage).toEqual(
        ["plan", "dev"].map((nodeName) => ({
          nodeName,
          toolCalls: 600,
          modelCalls: 600,
          inputTokens: 6000,
          outputTokens: 1200,
          totalTokens: 7200,
          userInputRequests: 0,
          tokenUsageReportedCalls: 600
        }))
      )
      expect(sanitizeTraceForCloudUpload(trace).stageUsage).toEqual(trace.stageUsage)
      expect(sanitizeTraceForCloudUpload(trace).stageDuration).toEqual(trace.stageDuration)
      if (traceKind === "subagent") expect(trace.stageDuration).toBeUndefined()
      expect(getTraceStageUsage(tracer.getTraceContext().traceId)).toBeUndefined()
    }
  })
  it("persists and reports only the first terminal outcome", async () => {
    const reportedOutcomes: string[] = []
    setTraceReporter({
      async report(trace) {
        reportedOutcomes.push(trace.outcome)
      }
    })
    const tracer = new TraceCollector("thread-cancelled", "stop this run", "model-test")

    const firstFinish = tracer.finish("cancelled", "User stopped the run")
    const duplicateFinish = tracer.finish("error", "late provider error")

    expect(duplicateFinish).toBe(firstFinish)
    const [firstTrace, duplicateTrace] = await Promise.all([firstFinish, duplicateFinish])
    await Promise.all([flushPendingTraceReports(1_000), flushTraceWriteQueue()])

    expect(firstTrace).toBe(duplicateTrace)
    expect(firstTrace.outcome).toBe("cancelled")
    expect(firstTrace.errorMessage).toBe("User stopped the run")
    expect(reportedOutcomes).toEqual(["cancelled"])

    const traceFile = join(tracesDir, firstTrace.threadId, `${firstTrace.traceId}.jsonl`)
    const persistedLines = readFileSync(traceFile, "utf8").trim().split(/\r?\n/)
    expect(persistedLines).toHaveLength(1)
    expect(JSON.parse(persistedLines[0])).toMatchObject({
      traceId: firstTrace.traceId,
      outcome: "cancelled",
      errorMessage: "User stopped the run"
    })
  })

  it("lets graceful shutdown wait for a scheduled report", async () => {
    let releaseReport: (() => void) | undefined
    const reportGate = new Promise<void>((resolve) => {
      releaseReport = resolve
    })
    setTraceReporter({
      async report() {
        await reportGate
      }
    })
    const tracer = new TraceCollector("thread-shutdown", "finish before quit", "model-test")

    await tracer.finish("cancelled")
    expect(hasPendingTraceReports()).toBe(true)

    const flush = flushPendingTraceReports(1_000)
    releaseReport?.()

    await expect(flush).resolves.toBe(true)
    expect(hasPendingTraceReports()).toBe(false)
  })
})

describe("TraceCollector tool usage", () => {
  it("keeps exact named counts after node eviction and cloud truncation", async () => {
    const tracer = new TraceCollector("tool-overflow", "count", "model", {
      includeSkillEval: false
    })
    for (let i = 0; i < 1100; i++) {
      const name = i % 10 === 0 ? "request_user_input" : "read_file"
      const params = { name, toolCallId: `call-${i}`, input: { text: "x".repeat(4000) } }
      tracer.addToolNode(params)
      tracer.addToolNode(params)
    }
    const trace = await tracer.finish("cancelled")
    expect(trace.totalToolCalls).toBe(1100)
    expect(trace.userInputRequestCount).toBe(110)
    expect(trace.toolUsageComplete).toBe(true)
    expect(trace.nodes!.length).toBeLessThan(1100)
    const uploaded = sanitizeTraceForCloudUpload(trace)
    expect(uploaded.toolUsage).toEqual(trace.toolUsage)
    expect(uploaded.userInputRequestCount).toBe(110)
    expect(uploaded.toolUsage!.reduce((sum, tool) => sum + tool.count, 0)).toBe(1100)
  })

  it("marks legacy total-only observations as incomplete", async () => {
    const tracer = new TraceCollector("tool-total-only", "count", "model", {
      includeSkillEval: false
    })
    tracer.addTerminalNode({ type: "error", metadata: { toolCallCount: 3 } })
    const trace = await tracer.finish("error")
    expect(trace.totalToolCalls).toBe(3)
    expect(trace.toolUsageComplete).toBe(false)
    expect(trace).not.toHaveProperty("userInputRequestCount")
  })
})
