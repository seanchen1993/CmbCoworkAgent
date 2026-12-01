import assert from "node:assert/strict"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

type FixtureWindow = Window & {
  fixture: { decisions: string[]; set: (state: string) => void }
}

async function main(): Promise<void> {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: String.raw`
import React, { useState } from "react"
import { createRoot } from "react-dom/client"
import { ToolCallRenderer } from "./src/renderer/src/components/chat/ToolCallRenderer"
import { MessageBubble } from "./src/renderer/src/components/chat/MessageBubble"
import { getWorkerToolUiKey } from "./src/renderer/src/lib/worker-tool-result-key"
import { formatCommandResult } from "./src/shared/command-result"
const f = window.fixture = { decisions: [], set: undefined }
function App() {
  const [state, set] = useState("legacyFailure")
  f.set = set
  if (state === "approvalBubble" || state === "approvalBatch") {
    const batch = state === "approvalBatch"
    const original = { id: "rewritten", name: "execute", args: { command: "echo ORIGINAL_HEAD" } }
    const second = { id: "second", name: "execute", args: { command: "echo ORIGINAL_TAIL" } }
    const head = { id: "approval-1", tool_call: original, command: "node -e EFFECTIVE_HEAD", cwd: "/final/head",
      reason: "Head review", allowed_decisions: ["approve", "reject"], _approvalTypes: ["approve", "reject"],
      pendingCount: batch ? 2 : 1, pendingToolCallIds: batch ? ["rewritten", "second"] : ["rewritten"] }
    const tail = { id: "approval-2", tool_call: second, command: "python EFFECTIVE_TAIL.py", cwd: "/final/tail",
      reason: "Tail review", allowed_decisions: ["approve", "reject"], _approvalTypes: ["approve", "reject"] }
    const message = { id: "assistant", role: "assistant", content: "", created_at: new Date(),
      tool_calls: batch ? [original, second] : [original] }
    const states = new Map([
      [getWorkerToolUiKey(message.id, original.id, 0), { id: original.id, status: "awaiting_approval",
        args: original.args, approvalRequest: head, updatedAt: new Date() }],
      [getWorkerToolUiKey(message.id, second.id, 1), { id: second.id, status: "awaiting_approval",
        args: second.args, approvalRequest: tail, updatedAt: new Date() }]
    ])
    return <MessageBubble message={message} pendingApproval={head} toolCallStates={states}
      threadId="fixture" isLoading={false} isStreaming={false} showAssistantMeta={false}
      onApprovalDecision={decision => { f.decisions.push(decision); set("running") }} />
  }
  const approval = state === "approval"
  const output = state === "legacyFailure"
    ? "Command forbidden: unsupported or dynamic shell syntax\n[Command failed with exit code 1]"
    : formatCommandResult({ output: "Command output", exitCode: state === "succeeded" ? 0 : null, executionStatus: state })
  return <ToolCallRenderer key={state} toolCall={{ id: "shell", name: "execute", args: {
    command: 'for f in "workspace/复核 A.txt"; do od -c "$f" | head -2; done'
  } }} threadId="fixture" status="completed" result={approval ? undefined : output}
    needsApproval={approval} approvalTypes={["approve", "reject"]} isStreaming={false}
    approvalCwd="/workspace" approvalReason="命令包含无法静态确认的行为。本次批准允许整段脚本产生副作用。"
    onApprovalDecision={decision => { f.decisions.push(decision); set(decision === "approve" ? "running" : "rejected") }} />
}
createRoot(document.getElementById("root")).render(<App />)
`
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    loader: { ".png": "dataurl" },
    alias: { "@": process.cwd() + "/src/renderer/src" },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
    plugins: [
      {
        name: "approval-bubble-fixture",
        setup(builder) {
          builder.onResolve({ filter: /^@\/lib\/thread-context$/ }, () => ({
            path: "thread-state",
            namespace: "approval-fixture"
          }))
          builder.onResolve(
            { filter: /^\.\/(MessageFeedbackDialog|HookLogViews|ModCards|StreamingMarkdown)$/ },
            (args) => ({ path: args.path, namespace: "approval-fixture" })
          )
          builder.onLoad({ filter: /.*/, namespace: "approval-fixture" }, (args) => ({
            contents:
              args.path === "thread-state"
                ? "const state={workspacePath:null,workspaceFiles:[]}; export const useThreadStateSelector=(_id,select)=>select(state);"
                : args.path.includes("HookLog")
                  ? "export const HookLogChip=()=>null"
                  : args.path.includes("Feedback")
                    ? "export const MessageFeedbackDialog=()=>null"
                    : args.path.includes("StreamingMarkdown")
                      ? "export const StreamingMarkdown=()=>null"
                      : "export const ModCards=()=>null",
            loader: "tsx"
          }))
        }
      }
    ]
  })
  const browser = await chromium.launch({
    ...(!existsSync(chromium.executablePath()) ? { channel: "chrome" } : {}),
    headless: true
  })
  const screenshots = mkdtempSync(join(tmpdir(), "shell-result-browser-"))
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 720 } })
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.setContent(`<style>
      body { background:#202020; color:#eee; font:15px system-ui; padding:20px }
      button { background:#292929; color:inherit; border:1px solid #666; padding:10px; cursor:pointer }
      pre { white-space:pre-wrap; padding:12px; background:#151515 }
      svg { width:16px; height:16px; vertical-align:middle }
      .text-status-critical { color:#ff7777 } .text-status-warning { color:#efc26f }
      .text-status-nominal { color:#42cf79 }
    </style><div id="root"></div>`)
    await page.addScriptTag({ content: result.outputFiles[0].text })
    await page.getByText("ERROR", { exact: true }).waitFor()
    await page.getByRole("button").first().click()
    assert.equal(await page.getByText("Command completed", { exact: true }).count(), 0)
    assert.equal(await page.getByText("RAW RESULT", { exact: true }).count(), 1)
    await page.screenshot({ path: join(screenshots, "legacy-blocked.png") })

    for (const [state, label] of [
      ["needs_review", "REVIEW"],
      ["running", "RUNNING"],
      ["rejected", "REJECTED"],
      ["blocked", "BLOCKED"],
      ["timed_out", "TIMEOUT"],
      ["unknown", "UNKNOWN"]
    ]) {
      await page.evaluate((value) => (window as FixtureWindow).fixture.set(value), state)
      await page.getByText(label, { exact: true }).waitFor()
      await page.getByRole("button").first().click()
      assert.equal(await page.getByText("Command completed", { exact: true }).count(), 0)
    }
    for (const [button, decision, label] of [
      ["运行", "approve", "RUNNING"],
      ["拒绝", "reject", "REJECTED"]
    ]) {
      await page.evaluate(() => (window as FixtureWindow).fixture.set("approval"))
      await page.getByRole("button", { name: button, exact: true }).waitFor()
      await page.getByText("工作目录 /workspace", { exact: true }).waitFor()
      await page
        .getByText("命令包含无法静态确认的行为。本次批准允许整段脚本产生副作用。", { exact: true })
        .waitFor()
      assert.equal(await page.getByRole("button", { name: "始终允许", exact: true }).count(), 0)
      assert.equal(await page.getByRole("button", { name: "本会话允许", exact: true }).count(), 0)
      await page.screenshot({ path: join(screenshots, "one-shot-review.png") })
      await page.getByRole("button", { name: button, exact: true }).click()
      await page.getByText(label, { exact: true }).waitFor()
      assert.equal(
        await page.evaluate(() => (window as FixtureWindow).fixture.decisions.at(-1)),
        decision
      )
    }
    assert.deepEqual(await page.evaluate(() => (window as FixtureWindow).fixture.decisions), [
      "approve",
      "reject"
    ])
    await page.evaluate(() => (window as FixtureWindow).fixture.set("succeeded"))
    await page.getByText("OK", { exact: true }).waitFor()
    await page.getByRole("button").first().click()
    await page.getByText("Command completed", { exact: true }).waitFor()
    await page.evaluate(() => (window as FixtureWindow).fixture.set("approvalBubble"))
    await page.getByText("Head review", { exact: true }).waitFor()
    let approvalText = await page.locator("#root").innerText()
    assert.match(approvalText, /node -e EFFECTIVE_HEAD/)
    assert.match(approvalText, /\/final\/head/)
    assert.doesNotMatch(approvalText, /ORIGINAL_HEAD/)
    assert.equal(await page.getByRole("button", { name: "运行", exact: true }).count(), 1)
    await page.getByRole("button", { name: "运行", exact: true }).click()
    await page.getByText("RUNNING", { exact: true }).waitFor()
    await page.evaluate(() => (window as FixtureWindow).fixture.set("approvalBatch"))
    await page.getByText("Tail review", { exact: true }).waitFor()
    approvalText = await page.locator("#root").innerText()
    assert.match(approvalText, /node -e EFFECTIVE_HEAD/)
    assert.match(approvalText, /python EFFECTIVE_TAIL.py/)
    assert.match(approvalText, /\/final\/head/)
    assert.match(approvalText, /\/final\/tail/)
    assert.doesNotMatch(approvalText, /ORIGINAL_HEAD|ORIGINAL_TAIL/)
    assert.doesNotMatch(approvalText, /YOLO/)
    assert.equal(await page.getByText("Head review", { exact: true }).count(), 1)
    assert.equal(await page.getByText("Tail review", { exact: true }).count(), 1)
    assert.equal(await page.getByRole("button", { name: "运行", exact: true }).count(), 0)
    await page.screenshot({ path: join(screenshots, "effective-batch-approval.png") })
    await page.getByRole("button", { name: "全部批准并执行", exact: true }).click()
    await page.getByText("RUNNING", { exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => (window as FixtureWindow).fixture.decisions),
      ["approve", "reject", "approve", "approve"])
    assert.deepEqual(errors, [])
    console.log("PASS shell command result browser regression")
    console.log("Screenshots " + screenshots)
  } finally {
    await browser.close()
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
