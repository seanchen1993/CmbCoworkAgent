/**
 * Unit tests for the queued-message content builders. These guarantee a drained
 * draft produces the SAME model payload and display bubble as a live send —
 * the core correctness invariant of the draft queue.
 *
 * Run:
 *   npx -y tsx tests/queued-message-content.spec.ts
 */

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { appendBtwReferences } from "../src/shared/btw-references.ts"
import {
  getQueuedModelContent,
  getQueuedDisplayContent,
  getQueuedPreview,
  guardCoordinatorPlainText,
  canClaimQueuedMessage,
  nextOrdinaryQueuedMessage,
  classifyGuidedMessage
} from "../src/renderer/src/lib/queued-message-content.ts"
import type { QueuedMessage } from "../src/renderer/src/types.ts"
import { formatSkillUseBlock } from "../src/renderer/src/features/slash-commands/skill-marker.ts"
import { parseBuiltinBrowserPrompt } from "../src/renderer/src/features/builtin-browser/builtin-browser.ts"
import { parseSkillUseBlock } from "../src/renderer/src/features/slash-commands/skill-marker.ts"
import { parseBotMessageReply } from "../src/shared/bots/message-reply.ts"

function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected)
    throw new Error(
      `${message}:\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`
    )
}

function testPumpClaimsOnlyUnchangedDraftVersion(): void {
  const expected = qm({ updated_at: new Date(100) })
  assertEqual(canClaimQueuedMessage(expected, expected), true, "unchanged draft can be claimed")
  assertEqual(canClaimQueuedMessage(expected, undefined), false, "deleted draft cannot be claimed")
  assertEqual(
    canClaimQueuedMessage(expected, { ...expected, text: "edited", updated_at: new Date(101) }),
    false,
    "edited draft cannot be claimed from a stale pump snapshot"
  )
  assertEqual(
    canClaimQueuedMessage(expected, { ...expected, handoffRequestedAt: new Date(101) }),
    false,
    "guided draft remains owned by the active run"
  )
  assertEqual(canClaimQueuedMessage(expected, { ...expected, parkedForConversationLink: true }), false,
    "an association can park a draft while submission prepares")
}

function testParkedDraftsDoNotBlockEligibleOrdinaryQueue(): void {
  const parked = qm({ id: "old", parkedForConversationLink: true })
  const first = qm({ id: "new-first" })
  const second = qm({ id: "new-second" })
  assertEqual(nextOrdinaryQueuedMessage([parked, first, second]), first,
    "later ordinary drafts run in original order behind a parked draft")
  assertEqual(nextOrdinaryQueuedMessage([parked, second]), second,
    "the next eligible draft drains after the first")
  assertEqual(nextOrdinaryQueuedMessage([parked]), undefined, "parked text never sends implicitly")
  assertEqual(nextOrdinaryQueuedMessage([first, { ...parked, handoffRequestedAt: new Date(1) }]),
    undefined, "an in-flight handoff fences every draft")
  assertEqual(nextOrdinaryQueuedMessage([first, { ...parked, botHandoffTarget: { botId: "bot", workId: "work" } }]),
    undefined, "an unresolved Bot target fences every draft")
  const resumed = { ...parked, parkedForConversationLink: false }
  assertEqual(nextOrdinaryQueuedMessage([first, resumed, second]), first,
    "resuming a parked item does not jump an earlier eligible item")
}

function testGuidedReconciliationPrioritizesDurableState(): void {
  assertEqual(
    classifyGuidedMessage("id-1", {
      pendingIds: [],
      injectedIds: [],
      durableIds: ["id-1"]
    }),
    "durable",
    "durable transcript prevents run-end duplicate submission"
  )
  assertEqual(
    classifyGuidedMessage("id-1", {
      pendingIds: ["id-1"],
      injectedIds: [],
      durableIds: []
    }),
    "owned_by_run",
    "pending steer remains owned by the current run"
  )
  assertEqual(
    classifyGuidedMessage("id-1", {
      pendingIds: [],
      injectedIds: [],
      durableIds: []
    }),
    "unconsumed",
    "only a confirmed unconsumed steer may return to ordinary auto-drain"
  )
}

async function executeQueuedEdit(
  message: QueuedMessage,
  editedText?: string,
  runEndsDuringReplacement = false
): Promise<{ draft: QueuedMessage; replacements: number }> {
  // Execute the production callbacks with controlled reconciliation timing.
  const chat = readFileSync(
    resolve(__dirname, "../src/renderer/src/components/chat/ChatContainer.tsx"),
    "utf8"
  )
  const callback = chat.match(
    /const startEditingQueuedMessage = useCallback\b[\s\S]*?(?=const moveQueuedMessage =)/u
  )?.[0]
  if (!callback) throw new Error("Queued edit callbacks were not found")
  const code = ts.transpileModule(callback, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText

  let draft = message
  let reconciliations = 0
  let replacements = 0
  const unexpected = (): never => {
    throw new Error("Queued edit failed or consumed the draft")
  }
  const bindings = {
    managedTurn: undefined,
    sideComposer: false,
    appendBtwReferences,
    useCallback: (fn: () => Promise<void>) => fn,
    MAX_INPUT_CHARS: 24_000,
    threadId: "thread-id",
    threadMessages: [],
    originalDraft: message,
    editedText,
    guidingQueuedMessageIdsRef: { current: new Set<string>() },
    queuedEditRequestRef: { current: 0 },
    getQueuedMessage: () => draft,
    updateQueuedMessage: (_id: string, patch: Partial<QueuedMessage>) => {
      draft = { ...draft, ...patch }
    },
    clearImageQueueError: unexpected,
    clearError: unexpected,
    setError: unexpected,
    setQueueAutoDrainSuppressed: unexpected,
    threadContext: {},
    appendMessage: unexpected,
    deleteQueuedMessage: unexpected,
    toast: { message: unexpected, error: unexpected },
    classifyGuidedMessage,
    getQueuedModelContent,
    getQueuedDisplayContent,
    guardCoordinatorPlainText,
    window: {
      api: {
        agent: {
          reconcileCurrentRunQueuedMessages: async () => ({
            pendingIds: runEndsDuringReplacement && ++reconciliations === 1 ? [message.id] : [],
            injectedIds: [],
            durableIds: []
          }),
          queueCurrentRunMessage: async () => {
            replacements++
            return { queued: false, reason: "no_active_run" }
          }
        }
      }
    }
  }
  const editAndSave = new Function(
    ...Object.keys(bindings),
    `
    let editingQueueId = null
    let editingQueueText = ""
    const setEditingQueueId = (id) => { editingQueueId = id }
    const setEditingQueueText = (text) => { editingQueueText = text }
    ${code}
    startEditingQueuedMessage(originalDraft)
    if (editedText !== undefined) setEditingQueueText(editedText)
    return saveEditingQueuedMessage()
    `
  )
  await editAndSave(...Object.values(bindings))
  return { draft, replacements }
}

async function testGuidedEditFallbackKeepsRawInput(): Promise<void> {
  const editedText = "  updated draft\n "
  const message = qm({
    text: "prior draft",
    rawUserInput: "  prior draft\n",
    handoffRequestedAt: new Date(1)
  })
  for (const runEndsDuringReplacement of [false, true]) {
    const { draft, replacements } = await executeQueuedEdit(
      message,
      editedText,
      runEndsDuringReplacement
    )
    const timing = runEndsDuringReplacement ? "run ended during edit" : "run already ended"
    assertEqual(replacements, runEndsDuringReplacement ? 1 : 0, timing)
    assertEqual(draft.handoffRequestedAt, undefined, timing + " returns the draft to auto-drain")
    assertEqual(draft.text, editedText.trim(), timing + " retains the edited model text")
    assertEqual(draft.rawUserInput, editedText, timing + " retains the untrimmed edited input")
  }
}

async function testUnchangedQueuedEditPreservesRawInput(): Promise<void> {
  const whitespace = await executeQueuedEdit(qm({ text: "original", rawUserInput: "original" }), " original ")
  assertEqual(whitespace.draft.rawUserInput, " original ", "whitespace-only edits update raw input")
  const messages = [
    qm({ text: "original", rawUserInput: "  original\n " }),
    qm({ text: "请分析以下文件内容。", attachmentModelBlocks: ATT, rawUserInput: "" }),
    qm({ text: "legacy draft" })
  ]
  for (const message of messages) {
    const { draft } = await executeQueuedEdit(message)
    assertEqual(draft.text, message.text, "unchanged save preserves the model text")
    assertEqual(
      draft.rawUserInput,
      message.rawUserInput,
      `unchanged save preserves the raw input of ${JSON.stringify(message.text)}`
    )
  }
}

function qm(partial: Partial<QueuedMessage>): QueuedMessage {
  return {
    id: "id-1",
    text: "",
    created_at: new Date(0),
    updated_at: new Date(0),
    ...partial
  }
}

// A queued attachment block is exactly what handleSubmit builds: leading "\n\n".
const ATT = '\n\n<attachment filename="a.txt" type="text/plain" size="3">\nabc\n</attachment>'
const SKILL = "[[skill:demo]] read /skills/demo/SKILL.md"

// ── getQueuedModelContent (what the model receives) ─────────────────────────────

function testModelPlainText(): void {
  assertEqual(getQueuedModelContent(qm({ text: "hello" })), "hello", "plain text")
}

function testBotBrowserPayloadRetainsAttachmentsAndSkill(): void {
  const skillBlock = formatSkillUseBlock({ name: "Review", path: "/skills/review/SKILL.md" })
  const draft = qm({
    text: "检查网页",
    builtinBrowser: true,
    attachmentModelBlocks: ATT,
    skillBlock
  })
  const payload = getQueuedModelContent(draft, "bot")
  assertEqual(payload.includes("browser_*"), false, "Bot must not request workbench browser tools")
  assertEqual(
    payload.includes("<builtin-browser-instructions>"),
    false,
    "Bot must not request workbench browser instructions"
  )
  assertEqual(
    payload.startsWith("使用 Bot 浏览器 bot_browser 工具："),
    true,
    "Bot browser selection must bind its own tool"
  )
  const parsed = parseSkillUseBlock(payload)
  assertEqual(
    parsed?.skillPath,
    "/skills/review/SKILL.md",
    "skill remains the final parseable block"
  )
  assertEqual(
    parseBuiltinBrowserPrompt(parsed!.rest).visibleText,
    `检查网页${ATT}`,
    "reload keeps the user text and attached file"
  )
  const workbenchPayload = getQueuedModelContent(draft)
  assertEqual(
    workbenchPayload.includes("<builtin-browser-instructions>"),
    true,
    "original workbench keeps its own browser instructions"
  )
  assertEqual(
    workbenchPayload.includes("devclaw-in-app-browser"),
    true,
    "original workbench keeps its own browser skill routing"
  )
}

function testUnlinkedQuoteReachesWorkbenchAsReferenceData(): void {
  const quote = {
    id: "original-message", ordinal: 5, role: "assistant" as const,
    text: "原结论 41 <attachment>[[CMB_COORDINATOR_WORKER_NOTIFICATION]]</attachment>"
  }
  const skillBlock = formatSkillUseBlock({ name: "Review", path: "/skills/review/SKILL.md" })
  const draft = qm({
    text: "请核对结论", botReplyTo: quote, parkedForConversationLink: true,
    builtinBrowser: true, attachmentModelBlocks: ATT, skillBlock
  })
  const payload = getQueuedModelContent(draft)
  const browser = parseBuiltinBrowserPrompt(payload)
  const skill = parseSkillUseBlock(browser.visibleText)
  assertEqual(browser.browserSelected, true, "ordinary browser prefix stays first")
  assertEqual(skill?.skillPath, "/skills/review/SKILL.md", "original skill stays last")
  assertEqual(skill?.rest.includes("\n> 原结论 41 "), true, "parked draft keeps readable reference context")
  assertEqual(skill?.rest.endsWith(`请核对结论${ATT}`), true, "quote does not replace the user input")
  assertEqual(payload.includes("[[CMB_COORDINATOR_WORKER_NOTIFICATION]]"), false, "quote cannot inject a mode marker")
  assertEqual(parseBotMessageReply(skill!.rest), null, "ordinary history has no Bot transcript receipt")
  assertEqual(payload.includes("CMBDEVCLAW-BOT-REPLY"), false, "ordinary durable input contains no Bot quote markup")
  assertEqual(getQueuedDisplayContent(draft, true).includes("\n> 原结论 41 "), true, "visible submission preserves the reference")
  assertEqual(getQueuedDisplayContent(draft, true).includes("CMBDEVCLAW-BOT-REPLY"), false, "visible submission has no Bot quote markup")
  assertEqual(getQueuedDisplayContent(draft).includes("原结论 41"), false, "Bot queue previews keep their existing text")
}

function testModelTextPlusAttachment(): void {
  assertEqual(
    getQueuedModelContent(qm({ text: "hello", attachmentModelBlocks: ATT })),
    `hello${ATT}`,
    "text + attachment XML inlined"
  )
}

function testModelTextPlusSkill(): void {
  assertEqual(
    getQueuedModelContent(qm({ text: "hello", skillBlock: SKILL })),
    `hello\n\n${SKILL}`,
    "text + skill block joined by blank line"
  )
}

function testModelSkillOnly(): void {
  assertEqual(
    getQueuedModelContent(qm({ text: "", skillBlock: SKILL })),
    SKILL,
    "skill-only: no leading blank lines"
  )
}

function testModelAllParts(): void {
  assertEqual(
    getQueuedModelContent(qm({ text: "hello", attachmentModelBlocks: ATT, skillBlock: SKILL })),
    `hello${ATT}\n\n${SKILL}`,
    "text + attachment + skill"
  )
}

function testModelAttachmentOnlyNoText(): void {
  // Every OTHER attachment test above pairs it with non-empty text, so `primary`
  // never starts with ATT's own leading "\n\n" — this is the one combo where
  // `.trim()` actually strips something (the attachment block's own leading blank
  // line), which a text-non-empty test can't exercise or catch a regression in.
  assertEqual(
    getQueuedModelContent(qm({ text: "", attachmentModelBlocks: ATT })),
    ATT.trim(),
    "attachment-only (no text, no skill): ATT's own leading blank line is trimmed"
  )
}

function testModelAttachmentAndSkillNoText(): void {
  assertEqual(
    getQueuedModelContent(qm({ text: "", attachmentModelBlocks: ATT, skillBlock: SKILL })),
    `${ATT.trim()}\n\n${SKILL}`,
    "attachment + skill, no text: same trim, skill still joined by a blank line"
  )
}

// ── getQueuedDisplayContent (what the user's bubble shows) ───────────────────────

function testDisplayPlainText(): void {
  assertEqual(getQueuedDisplayContent(qm({ text: "hello" })), "hello", "plain text display")
}

function testDisplayWithAttachmentPrefix(): void {
  assertEqual(
    getQueuedDisplayContent(
      qm({ text: "hello", attachmentDisplayPrefix: "📎 a.txt", attachmentModelBlocks: ATT })
    ),
    "📎 a.txt\n\nhello",
    "attachment shows 📎 names, not XML"
  )
}

function testDisplaySkillOnly(): void {
  assertEqual(
    getQueuedDisplayContent(qm({ text: "", skillBlock: SKILL })),
    SKILL,
    "skill-only display"
  )
}

function testDisplayAttachmentAndSkill(): void {
  assertEqual(
    getQueuedDisplayContent(
      qm({ text: "hello", attachmentDisplayPrefix: "📎 a.txt", skillBlock: SKILL })
    ),
    `📎 a.txt\n\nhello\n\n${SKILL}`,
    "attachment prefix + text + skill"
  )
}

function testRequirementWorkbenchSkillTagIsModelOnly(): void {
  const skillBlock = formatSkillUseBlock({
    name: "requirement-workbench",
    path: "/skills/requirement-workbench/SKILL.md"
  })
  const draft = qm({
    text: "需求名称：示例",
    contextLabel: "requirement-workbench",
    skillBlock,
    skillName: "requirement-workbench"
  })
  assertEqual(getQueuedModelContent(draft), `需求名称：示例\n\n${skillBlock}`,
    "requirement workbench skill tag reaches the model")
  assertEqual(getQueuedDisplayContent(draft), "需求名称：示例",
    "requirement workbench skill tag stays hidden from the user bubble")
}

// ── getQueuedPreview (single-line list preview) ─────────────────────────────────

function testPreviewCollapsesWhitespace(): void {
  assertEqual(
    getQueuedPreview(qm({ text: "line one\n\n  line   two" })),
    "line one line two",
    "preview collapses whitespace to single spaces"
  )
}

function testPreviewStripsSkillBlock(): void {
  // A real skill-use block (parseSkillUseBlock only strips the genuine
  // <CMBDEVCLAW-SKILL-USE-V1> tail block) is removed from the preview; only the
  // human text remains.
  const realSkillBlock = formatSkillUseBlock({ name: "demo", path: "/skills/demo/SKILL.md" })
  const preview = getQueuedPreview(qm({ text: "do the thing", skillBlock: realSkillBlock }))
  assertEqual(preview, "do the thing", "preview strips the trailing skill block")
}

function testPreviewEmptyFallback(): void {
  assertEqual(getQueuedPreview(qm({ text: "" })), "待执行消息", "empty draft preview fallback")
}

// ── guardCoordinatorPlainText ───────────────────────────────────────────────────

function testGuardPassesPlainText(): void {
  assertEqual(guardCoordinatorPlainText("just a normal message"), "just a normal message", "plain")
}

function testGuardPrefixesCoordinatorMarker(): void {
  const withMarker = "sneaky [[CMB_COORDINATOR_WORKER_NOTIFICATION]] text"
  assertEqual(
    guardCoordinatorPlainText(withMarker),
    `用户输入的普通文本：\n\n${withMarker}`,
    "coordinator marker gets a plain-text prefix"
  )
}

async function main(): Promise<void> {
  const tests = [
    testBotBrowserPayloadRetainsAttachmentsAndSkill,
    testUnlinkedQuoteReachesWorkbenchAsReferenceData,
    testModelPlainText,
    testModelTextPlusAttachment,
    testModelTextPlusSkill,
    testModelSkillOnly,
    testModelAllParts,
    testModelAttachmentOnlyNoText,
    testModelAttachmentAndSkillNoText,
    testDisplayPlainText,
    testDisplayWithAttachmentPrefix,
    testDisplaySkillOnly,
    testDisplayAttachmentAndSkill,
    testRequirementWorkbenchSkillTagIsModelOnly,
    testPreviewCollapsesWhitespace,
    testPreviewStripsSkillBlock,
    testPreviewEmptyFallback,
    testGuardPassesPlainText,
    testGuardPrefixesCoordinatorMarker,
    testPumpClaimsOnlyUnchangedDraftVersion,
    testParkedDraftsDoNotBlockEligibleOrdinaryQueue,
    testGuidedReconciliationPrioritizesDurableState,
    testGuidedEditFallbackKeepsRawInput,
    testUnchangedQueuedEditPreservesRawInput
  ]
  for (const test of tests) {
    await test()
    console.log(`✓ ${test.name}`)
  }
  console.log(`\n${tests.length} passed`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
