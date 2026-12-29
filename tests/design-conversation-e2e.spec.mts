import assert from "node:assert/strict"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { build } from "esbuild"
import { chromium } from "playwright"
import { NativeSqliteAdapter } from "../src/main/db/native-sqlite-adapter"
import { DesignSessionStore } from "../src/main/services/design/session-store"
import { DesignRunManager } from "../src/main/services/design/run-manager"
import { CanvasDocumentService, EMPTY_CANVAS_SCENE } from "../src/main/services/design/canvas/document-service"
import { executeDesignPatch, DesignPatchProtocolError } from "../src/main/services/design/patch-executor"
import { sourceHash } from "../src/main/services/design/document-index"
import { designAttr, designSourceNodes } from "../src/shared/design-node-ids"
import { buildReadOnlyHtmlEvidence } from "../src/main/services/design/read-only-context"
import {
  createDesignState,
  shouldUseReadOnlyAnswer,
  type DesignRunEvent,
  type DesignRunRequest,
  type DesignSessionSnapshot
} from "../src/shared/managed-design-session"
import type { AppliedDesignCandidate } from "../src/main/services/design/patch-applier"

interface RuntimeHarness {
  db: NativeSqliteAdapter
  store: DesignSessionStore
  manager: DesignRunManager
  emitters: Map<string, (event: DesignRunEvent) => void>
  completions: Map<string, () => void>
  calls: DesignRunRequest[]
}

function makeHarness(): RuntimeHarness {
  const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
  const store = new DesignSessionStore(db)
  const emitters = new Map<string, (event: DesignRunEvent) => void>()
  const completions = new Map<string, () => void>()
  const calls: DesignRunRequest[] = []
  const manager = new DesignRunManager(store, {
    execute: (request, _runId, emit) => {
      calls.push(request)
      emitters.set(request.requestId, emit)
      return new Promise<void>((resolve) => completions.set(request.requestId, resolve))
    },
    abort: () => undefined,
    finalize: (event) => event,
    publish: () => undefined
  })
  return { db, store, manager, emitters, completions, calls }
}

function seedHtmlSession(harness: RuntimeHarness, id = "ds_conversation"): DesignSessionSnapshot {
  const state = createDesignState()
  state.html = '<html><body><main id="main">原始页面</main></body></html>'
  state.artifactPath = "/workspace/index.html"
  state.artifactRevision = 1
  state.inputValue = "未发送的下一条要求"
  state.attachedFiles = [{
    filename: "brief.md",
    filePath: "/workspace/brief.md",
    content: "保留这份附件",
    mimeType: "text/markdown",
    size: 8,
    truncated: false
  }]
  state.comments = [{ id: "comment-1", text: "保留导航", anchor: { id: "nav" } }]
  state.drawNotes = [{ id: "note-1", text: "不要裁剪", pageX: 10, pageY: 20 }]
  state.selectedSkill = { name: "销售技能", path: "/workspace/SKILL.md" }
  return harness.manager.create({
    id,
    meta: { id, title: "对话回归", createdAt: 1, updatedAt: 1 },
    state,
    workspacePath: "/workspace"
  })
}

async function settle(harness: RuntimeHarness, requestId: string): Promise<void> {
  harness.completions.get(requestId)?.()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function runManagerAndContextChecks(): Promise<void> {
  const harness = makeHarness()
  try {
    seedHtmlSession(harness)
    const before = harness.manager.get("ds_conversation")
    const answerRequest = {
      requestId: "answer-1",
      designSessionId: "ds_conversation",
      kind: "answer" as const,
      intent: "read_only" as const,
      prompt: "都改了哪些地方",
      cleanUserMsg: "都改了哪些地方"
    }
    harness.manager.start(answerRequest)
    await Promise.resolve()
    await Promise.resolve()
    harness.emitters.get("answer-1")!({ type: "model_activity", activity: { scope: "answer", label: "整理页面证据" } })
    harness.emitters.get("answer-1")!({ type: "model_activity", activity: { scope: "answer:analysis", label: "分析问题" } })
    harness.emitters.get("answer-1")!({ type: "done", answer: "方案 2 是把按钮改成蓝色" })
    await settle(harness, "answer-1")
    const afterAnswer = harness.manager.get("ds_conversation")
    assert.equal(afterAnswer.state.html, before.state.html)
    assert.equal(afterAnswer.state.artifactRevision, before.state.artifactRevision)
    assert.equal(afterAnswer.state.inputValue, "未发送的下一条要求")
    assert.equal(afterAnswer.state.attachedFiles?.[0].filename, "brief.md")
    assert.equal(afterAnswer.state.comments[0].text, "保留导航")
    assert.equal(afterAnswer.state.drawNotes[0].text, "不要裁剪")
    assert.equal(afterAnswer.state.selectedSkill?.name, "销售技能")
    assert.equal(afterAnswer.state.readOnlyTurns?.length, 1)

    harness.manager.start({
      requestId: "continuation-1",
      designSessionId: "ds_conversation",
      kind: "agent",
      prompt: "按你刚才说的改"
    })
    await Promise.resolve()
    await Promise.resolve()
    assert.match(harness.calls.at(-1)!.prompt, /方案 2 是把按钮改成蓝色/)
    harness.emitters.get("continuation-1")!({ type: "error", error: "测试停止" })
    await settle(harness, "continuation-1")

    harness.manager.start({
      requestId: "agent-history",
      designSessionId: "ds_conversation",
      kind: "agent",
      prompt: "更新页面"
    })
    await Promise.resolve()
    await Promise.resolve()
    harness.emitters.get("agent-history")!({
      type: "done",
      html: '<html><body><main id="main">新页面</main></body></html>'
    })
    await settle(harness, "agent-history")
    assert.equal(harness.store.listChangeHistory("ds_conversation").length, 1)

    const historySnapshot = harness.manager.get("ds_conversation")
    assert.equal(historySnapshot.state.canUndoPatch, false)

    const readOnlyQuestion = "页面现在是什么颜色？"
    const confirmed = { id: "brief", revision: 1, prompt: "", userPrompt: "", status: "confirmed" as const }
    const pending = { id: "brief", revision: 0, prompt: "", userPrompt: "", status: "pending" as const }
    assert.equal(shouldUseReadOnlyAnswer(readOnlyQuestion, { html: "", draftPreview: null, canvas: undefined, brief: undefined }), false)
    assert.equal(shouldUseReadOnlyAnswer(readOnlyQuestion, { html: "", draftPreview: null, canvas: { source: "blank", revision: 0 }, brief: confirmed }), false)
    assert.equal(shouldUseReadOnlyAnswer(readOnlyQuestion, { html: "", draftPreview: null, canvas: { source: "blank", revision: 1 }, brief: confirmed }), true)
    assert.equal(shouldUseReadOnlyAnswer(readOnlyQuestion, { html: "<html></html>", draftPreview: null, canvas: undefined, brief: pending }), false)
    assert.equal(shouldUseReadOnlyAnswer(readOnlyQuestion, { html: "<html></html>", draftPreview: null, canvas: undefined, brief: confirmed }), true)

    const longHtml = `<html><body><section id="head">头部</section>${"x".repeat(30_000)}<section id="tail">尾部唯一证据</section></body></html>`
    const evidence = buildReadOnlyHtmlEvidence(longHtml, "尾部唯一证据", 4 * 1024)
    assert.ok(evidence.truncated)
    assert.match(evidence.text, /尾部唯一证据/)
    assert.ok(evidence.bytes <= 4 * 1024)

    const patchBaseHtml = '<html><body><button id="save">保存</button></body></html>'
    const patchTarget = designSourceNodes(patchBaseHtml).find((node) => designAttr(node.element, "id") === "save")!
    const patchBase = {
      html: patchBaseHtml,
      artifactRevision: 0,
      tweaks: null,
      signal: new AbortController().signal,
      request: { targets: [{ nodeId: patchTarget.id }], artifactRevision: 0, variationId: null },
      instruction: "修改按钮颜色",
      status: () => undefined,
      validate: async (_candidate: AppliedDesignCandidate) => []
    }
    const answerWithoutEdit = await executeDesignPatch({
      ...patchBase,
      intent: "ambiguous",
      complete: async () => ({ content: JSON.stringify({ action: "answer", message: "当前没有修改" }) })
    })
    assert.equal(answerWithoutEdit.kind, "answer")
    assert.equal(answerWithoutEdit.message, "当前没有修改")
    await assert.rejects(
      executeDesignPatch({
        ...patchBase,
        intent: "ambiguous",
        complete: async () => ({ content: "不是 JSON" })
      }),
      (error: unknown) => error instanceof DesignPatchProtocolError && !(error instanceof SyntaxError)
    )
    await assert.rejects(
      executeDesignPatch({ ...patchBase, intent: "read_only", complete: async () => ({ content: "{}" }) }),
      (error: unknown) => error instanceof DesignPatchProtocolError
    )

    const canvasDir = mkdtempSync(join(tmpdir(), "design-conversation-canvas-"))
    try {
      const canvas = new CanvasDocumentService(harness.store, harness.manager)
      const created = await canvas.create({ requestId: "conversation-canvas", workspace: canvasDir })
      const nodes = Array.from({ length: 110 }, (_, index) => [
        `layer-${index}`,
        { name: `Layer ${index}`, type: index < 12 ? "PAGE" : "TEXT", text: "文本".repeat(200), x: index, y: index, width: 100, height: 40 }
      ])
      await canvas.commitCandidate(created.id, "summary", 0, JSON.stringify({ ...EMPTY_CANVAS_SCENE, revision: 1, graph: { nodes: { entries: nodes } } }))
      const summary = await canvas.readReadOnlySummary(created.id)
      assert.equal(summary.selection, "unknown")
      assert.equal(summary.pages.length, 12)
      assert.equal(summary.layers.length, 100)
      assert.ok(summary.text.reduce((total, item) => total + item.text.length, 0) <= 4_000)
    } finally {
      rmSync(canvasDir, { recursive: true, force: true })
    }
  } finally {
    harness.db.close()
  }
}

async function runPatchHistoryChecks(): Promise<void> {
  const harness = makeHarness()
  try {
    const state = createDesignState()
    state.html = '<html><body><p>before</p></body></html>'
    state.artifactPath = "/workspace/index.html"
    harness.manager.create({ id: "ds_patch_history", meta: { id: "ds_patch_history", title: "补丁", createdAt: 1, updatedAt: 1 }, state, workspacePath: "/workspace" })
    const base = harness.manager.get("ds_patch_history").state.html
    harness.manager.start({
      requestId: "patch-history-run",
      designSessionId: "ds_patch_history",
      kind: "patch",
      prompt: "修改正文",
      patch: { targets: [], artifactRevision: 0, variationId: null }
    })
    await Promise.resolve()
    await Promise.resolve()
    const next = '<html><body><p>after</p></body></html>'
    harness.emitters.get("patch-history-run")!({
      type: "done",
      html: next,
      patchResult: {
        patch: { id: "patch-1", revision: 1, mode: "live", targetIds: [], summary: "更新正文" },
        baseSourceHash: sourceHash(base),
        baseTweakRevision: 0,
        tweakReads: {},
        tweakUpdates: {}
      }
    })
    await settle(harness, "patch-history-run")
    const undone = harness.manager.patchHistory("ds_patch_history", "undo", 1)
    assert.equal(undone.state.html, base)
    assert.equal(undone.state.messages.at(-1)?.tags?.[0], "patch-history")
    assert.match(undone.state.apiHistory.at(-1)?.content ?? "", /撤销/)
    const redone = harness.manager.patchHistory("ds_patch_history", "redo", 2)
    assert.equal(redone.state.html, next)
    assert.equal(redone.state.messages.at(-1)?.tags?.[0], "patch-history")
    assert.match(redone.state.apiHistory.at(-1)?.content ?? "", /重做/)
  } finally {
    harness.db.close()
  }
}

async function runBrowserChecks(): Promise<void> {
  const bundle = await build({
    stdin: {
      contents: `
        import React, { useState } from "react";
        import { createRoot } from "react-dom/client";
        import { UserInputRequestDialog } from "./src/renderer/src/components/chat/UserInputRequestDialog";
        import { DesignLiveOutput } from "./src/renderer/src/components/design/DesignLiveOutput";
        import { ContextPill } from "./src/renderer/src/components/design/DesignControls";
        function App() {
          const question = { id: "scope", header: "范围", question: "选择范围", options: [{ label: "首页", description: "保留首页" }, { label: "全部", description: "保留全部" }] };
          const [request, setRequest] = useState({ requestId: "input-1", threadId: "design-main", questions: [question], createdAt: new Date().toISOString() });
          const [queue, setQueue] = useState(["input-1"]);
          const [submitting, setSubmitting] = useState(false);
          const [submitError, setSubmitError] = useState("");
          const [activityLabel, setActivityLabel] = useState("整理页面证据");
          const [skill, setSkill] = useState(true);
          const [submitted, setSubmitted] = useState(0);
          const onSubmit = () => { setSubmitted(value => value + 1); setSubmitError("输入请求已失效，请重新等待技能提问"); };
          Object.assign(window, {
            designConversation: {
              setSubmitting: (value) => setSubmitting(value),
              setRejected: (value) => setSubmitError(value),
              setActivity: (value) => setActivityLabel(value),
              enqueue: () => { setQueue(value => [...value, "input-2"]); },
              resolve: () => { setQueue(value => value.slice(1)); setSubmitError(""); },
              submitted: () => submitted,
              queue: () => queue
            }
          });
          return <main style={{ width: "100%", height: "100vh", position: "relative" }}>
            {skill && <ContextPill icon="⚙" label="销售技能" statusColor="var(--primary)" removeLabel="取消会话技能" onRemove={() => setSkill(false)} />}
            <UserInputRequestDialog request={queue.length ? request : null} onSubmit={onSubmit} submitting={submitting} submitError={submitError || null} />
            <DesignLiveOutput output={{ phase: "model", text: "", chars: 0, startedAt: Date.now(), updatedAt: Date.now(), activityLabel }} />
            <span data-testid="queue-size">{queue.length}</span>
          </main>;
        }
        createRoot(document.getElementById("root")).render(<App />);
      `,
      resolveDir: process.cwd(),
      loader: "tsx"
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    alias: { "@": join(process.cwd(), "src/renderer/src") },
    plugins: [
      {
        name: "conversation-e2e-stubs",
        setup(build) {
          build.onResolve({ filter: /@\/components\/ui\/button$/ }, () => ({ path: "button-stub", namespace: "conversation" }))
          build.onLoad({ filter: /.*/, namespace: "conversation" }, () => ({ contents: `import React from "react"; export const Button = (props) => React.createElement("button", props);`, loader: "js", resolveDir: process.cwd() }))
          build.onResolve({ filter: /@\/lib\/store$/ }, () => ({ path: "store-stub", namespace: "conversation-store" }))
          build.onLoad({ filter: /.*/, namespace: "conversation-store" }, () => ({ contents: `export const useAppStore = { getState: () => ({ showCustomizeView: false }) };`, loader: "js" }))
          build.onResolve({ filter: /@\/lib\/chat-pane-escape$/ }, () => ({ path: "escape-stub", namespace: "conversation-escape" }))
          build.onLoad({ filter: /.*/, namespace: "conversation-escape" }, () => ({ contents: `export const getChatEscapeOverlay = () => null;`, loader: "js" }))
          build.onResolve({ filter: /@\/lib\/utils$/ }, () => ({ path: "utils-stub", namespace: "conversation-utils" }))
          build.onLoad({ filter: /.*/, namespace: "conversation-utils" }, () => ({ contents: `export const cn = (...values) => values.filter(Boolean).join(" ");`, loader: "js" }))
          build.onResolve({ filter: /@\/lib\/user-input-answer$/ }, () => ({ path: "answer-stub", namespace: "conversation-answer" }))
          build.onLoad({ filter: /.*/, namespace: "conversation-answer" }, () => ({ contents: `export const emptyUserInputDraft = (requestId) => ({ requestId, answers: {}, activeIndex: 0 }); export const userInputAnswers = (questions, answers) => Object.keys(answers).length ? answers : null;`, loader: "js" }))
          build.onResolve({ filter: /\/bots\/BotQuestionInput$/ }, () => ({ path: "bot-stub", namespace: "conversation-bot" }))
          build.onLoad({ filter: /.*/, namespace: "conversation-bot" }, () => ({ contents: `export const BotQuestionInput = () => null;`, loader: "js" }))
          build.onResolve({ filter: /\/DesignReasoning$/ }, () => ({ path: "reasoning-stub", namespace: "conversation-reasoning" }))
          build.onLoad({ filter: /.*/, namespace: "conversation-reasoning" }, () => ({ contents: `export const DesignReasoning = () => null;`, loader: "js" }))
          build.onResolve({ filter: /@\/components\/ui\/popover$/ }, () => ({ path: "popover-stub", namespace: "conversation-popover" }))
          build.onLoad({ filter: /.*/, namespace: "conversation-popover" }, () => ({ contents: `export const Popover=({children})=>children; export const PopoverContent=({children})=>children; export const PopoverTrigger=({children})=>children;`, loader: "js" }))
          build.onResolve({ filter: /\/styles$/ }, () => ({ path: "styles-stub", namespace: "conversation-styles" }))
          build.onLoad({ filter: /.*/, namespace: "conversation-styles" }, () => ({ contents: `export const S = {};`, loader: "js" }))
        }
      }
    ]
  })
  const server = createServer((request, response) => {
    if (request.url === "/app.js") {
      response.setHeader("Content-Type", "text/javascript")
      response.end(bundle.outputFiles[0].contents)
      return
    }
    response.setHeader("Content-Type", "text/html")
    response.end("<!doctype html><html><body><div id=\"root\"></div><script src=\"/app.js\"></script></body></html>")
  })
  let serverStarted = false
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null
  try {
    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        serverStarted = true
        server.off("error", onError)
        resolve()
      }
      const onError = (error: Error) => {
        server.off("listening", onListening)
        reject(error)
      }
      server.once("listening", onListening)
      server.once("error", onError)
      server.listen(0, "127.0.0.1")
    })
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined })
    const page = await browser.newPage({ viewport: { width: 390, height: 520 } })
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    await page.getByRole("dialog").waitFor()
    assert.match(await page.locator("body").innerText(), /需要用户输入/)
    const submitButton = page.getByRole("button", { name: "提交" })
    assert.equal(await submitButton.isDisabled(), true)
    const focusState = await page.getByRole("dialog").evaluate((dialog) => {
      const active = document.activeElement
      return {
        contained: Boolean(active && dialog.contains(active)),
        tagName: active?.tagName ?? null,
        role: active?.getAttribute("role") ?? null
      }
    })
    assert.equal(focusState.contained, true)
    assert.ok(focusState.tagName === "BUTTON" || focusState.role === "radio")
    await page.getByRole("radio").first().click()
    assert.equal(await submitButton.isDisabled(), false)
    const dialogClass = await page.locator("div.absolute").first().getAttribute("class")
    assert.match(dialogClass ?? "", /max-h-/)
    assert.doesNotMatch(dialogClass ?? "", /min-h-\[320px\]/)
    assert.ok(await page.locator(".overflow-y-auto").count() >= 1)
    await page.evaluate(() => (window as any).designConversation.setSubmitting(true))
    await submitButton.waitFor({ state: "visible" })
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "提交" && (button as HTMLButtonElement).disabled
      )
    )
    assert.equal(await submitButton.isDisabled(), true)
    await page.evaluate(() => (window as any).designConversation.setSubmitting(false))
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "提交" && !(button as HTMLButtonElement).disabled
      )
    )
    assert.equal(await submitButton.isDisabled(), false)
    await submitButton.click()
    await page.getByRole("alert").waitFor()
    assert.match(await page.getByRole("alert").innerText(), /输入请求已失效/)
    assert.equal(await page.getByRole("dialog").count(), 1)
    await page.evaluate(() => (window as any).designConversation.enqueue())
    await page.waitForFunction(() => document.querySelector("[data-testid=queue-size]")?.textContent === "2")
    assert.equal(await page.locator("[data-testid=queue-size]").innerText(), "2")
    await page.evaluate(() => (window as any).designConversation.resolve())
    await page.waitForFunction(() => document.querySelector("[data-testid=queue-size]")?.textContent === "1")
    assert.equal(await page.locator("[data-testid=queue-size]").innerText(), "1")
    assert.match(await page.locator("body").innerText(), /整理页面证据/)
    await page.evaluate(() => (window as any).designConversation.setActivity("分析问题"))
    await page.getByText("分析问题").waitFor()
    await page.getByRole("button", { name: "取消会话技能" }).click()
    assert.equal(await page.getByRole("button", { name: "取消会话技能" }).count(), 0)
  } finally {
    if (browser) await browser.close()
    if (serverStarted)
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

await runManagerAndContextChecks()
await runPatchHistoryChecks()
await runBrowserChecks()
console.log("Design conversation E2E passed")
