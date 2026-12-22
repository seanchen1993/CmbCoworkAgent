/**
 * Zhaohu interaction cards.
 *
 * The invariant these tests exist to hold is that a card is an affordance, not
 * an authority: it must reach the runtime through exactly the short code a
 * typed command would consume, it must never answer for a principal it was not
 * published to, and it must never be the reason a gate becomes unanswerable.
 */
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import initSqlJs from "sql.js"
import { ApprovalDecisionBroker } from "../src/main/agent/approval-decision-broker"
import type { ThreadRow } from "../src/main/db"
import type { ApprovalDecision, ApprovalRequest } from "../src/main/types"
import {
  assertRemoteImCardReceiptV1,
  assertRemoteImCardSendV1,
  assertRemoteImCardUpdateV1,
  type RemoteImCardReceiptV1,
  type RemoteImCardSendV1,
  type RemoteImCardUpdateV1,
  type RemoteImReplyV1
} from "../src/shared/im-gateway-contract"
import {
  BIZ_RETRY_CHOICE_KEY,
  BIZ_RETRY_MESSAGE_KEY,
  buildAnsweredCard,
  buildApprovalCard,
  buildBizRetryCard,
  buildBoundCard,
  buildExpiredCard,
  buildHarnessDecisionResolvedCard,
  buildHumanGateCard,
  buildQuestionCard,
  buildResolvedCard,
  buildTargetBindCard,
  IM_CARD_TEXT_MODE_HINT,
  QUESTION_OTHER_SUFFIX,
  TARGET_BIND_MODE_INHERIT,
  TARGET_BIND_MODE_KEY,
  TARGET_BIND_TARGET_KEY,
  type CardComponent
} from "../src/main/services/im/card-builder"
import { ImCardInteractionStore } from "../src/main/services/im/card-interaction-store"
import { ImCardPublisher } from "../src/main/services/im/card-publisher"
import { ImCardReceiptRouter } from "../src/main/services/im/card-receipt-router"
import { ImConversationStateStore } from "../src/main/services/im/conversation-state"
import { ImEventStore } from "../src/main/services/im/event-store"
import type { ImGatewayClientPort } from "../src/main/services/im/gateway-client"
import type { ImPersistenceDependencies } from "../src/main/services/im/persistence"
import { ImRemoteApprovalAuditStore } from "../src/main/services/im/remote-approval-audit-store"
import { ImRemoteApprovalService } from "../src/main/services/im/remote-approval-service"
import { ImRemoteGrantStore } from "../src/main/services/im/remote-grant-store"
import { buildImProactiveReplies } from "../src/main/services/im/reply-segmentation"
import { ensureImServiceSchema } from "../src/main/services/im/schema"
import { ImWithheldTextNotices } from "../src/main/services/im/withheld-text-notices"

const ROUTE = { principalId: "principal-1", conversationKey: "conversation-1" }

class RecordingGateway implements Partial<ImGatewayClientPort> {
  readonly sent: RemoteImCardSendV1[] = []
  readonly updated: RemoteImCardUpdateV1[] = []
  readonly acknowledged: string[] = []
  authenticated = true
  accept = true
  updateOutcome: { state: "rejected"; reasonCode?: string; resultUnknown?: boolean } | null = null

  isAuthenticated(): boolean {
    return this.authenticated
  }
  async sendCard(card: RemoteImCardSendV1) {
    assertRemoteImCardSendV1(card)
    this.sent.push(card)
    return this.accept
      ? ({ state: "accepted" } as const)
      : ({ state: "rejected", reasonCode: "CARD_REJECTED" } as const)
  }
  async updateCard(update: RemoteImCardUpdateV1) {
    assertRemoteImCardUpdateV1(update)
    if (this.updateOutcome) return this.updateOutcome
    this.updated.push(update)
    return { state: "accepted" } as const
  }
  async acknowledgeCardReceipt(receiptId: string): Promise<void> {
    this.acknowledged.push(receiptId)
  }
}

function approvalRequest(cwd: string, id = "req-1"): ApprovalRequest {
  return {
    id,
    tool_call: {
      id: `tool-${id}`,
      name: "edit_file",
      args: {},
      metadata: null,
      status: "pending",
      thread_values: null,
      title: null
    },
    allowed_decisions: ["approve", "reject"],
    safety_level: "needs_approval",
    operation: "edit_file",
    cwd,
    filePath: join(cwd, "config.ts"),
    allowed_approval_types: ["approve", "reject"]
  }
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return
    await new Promise<void>((done) => setTimeout(done, 0))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function createContext() {
  const root = await mkdtemp(join(tmpdir(), "cmb-im-card-"))
  const SQL = await initSqlJs()
  const database = new SQL.Database()
  ensureImServiceSchema(database)
  const clock = { now: Date.parse("2026-09-09T08:00:00.000Z") }
  const persistence: ImPersistenceDependencies = {
    getDatabase: () => database,
    markDirty: () => undefined,
    flushStrict: async () => undefined,
    now: () => clock.now
  }
  const conversations = new ImConversationStateStore(persistence)
  const grants = new ImRemoteGrantStore(persistence, () => "grant-thread-1")
  const events = new ImEventStore(persistence)
  let auditSequence = 0
  const audits = new ImRemoteApprovalAuditStore(persistence, () => `audit-${++auditSequence}`)
  await conversations.ensureConversation(ROUTE)
  await grants.enableThreadGrant({ route: ROUTE, threadId: "thread-1", title: "快捷支付" })

  const thread: ThreadRow = {
    thread_id: "thread-1",
    created_at: clock.now,
    updated_at: clock.now,
    title: "快捷支付",
    status: "idle",
    thread_values: null,
    metadata: JSON.stringify({ workspacePath: root, agentMode: "normal" })
  }
  const gateway = new RecordingGateway()
  let interactionSequence = 0
  const interactions = new ImCardInteractionStore(
    () => `interaction-${++interactionSequence}`,
    () => clock.now
  )
  const warnings: string[] = []
  const cards = new ImCardPublisher({
    gateway: gateway as unknown as ImGatewayClientPort,
    interactions,
    createIdempotencyKey: () => `idem-${interactionSequence}`,
    warn: (message) => warnings.push(message)
  })
  const broker = new ApprovalDecisionBroker()
  const codes = ["A1B2C3", "D4E5F6", "AAA111"]
  const approvals = new ImRemoteApprovalService({
    broker,
    conversations,
    access: { getThreadGrant: (threadId) => grants.getThreadGrant(threadId) },
    grants,
    events,
    audits,
    cards,
    getThread: (threadId) => (threadId === thread.thread_id ? thread : null),
    getSettings: () => ({
      enabled: true,
      gatewayUrl: null,
      remoteAccess: "inbox-only",
      remoteApprovalEnabled: true
    }),
    createCode: () => codes.shift() ?? "ZZZ999",
    warn: () => undefined
  })
  approvals.registerReplyDrainer({
    sendPending: async () => ({ sent: 0, failed: 0, unknown: 0, deferred: 0 })
  })

  function register(request: ApprovalRequest): ApprovalDecision[] {
    const decisions: ApprovalDecision[] = []
    broker.register({
      request,
      threadId: thread.thread_id,
      runtimeThreadId: thread.thread_id,
      resolve: (decision) => {
        decisions.push(decision)
        broker.unregister(request.id)
      }
    })
    return decisions
  }

  return {
    root,
    gateway,
    cards,
    interactions,
    approvals,
    events,
    broker,
    register,
    warnings,
    async dispose() {
      approvals.dispose()
      database.close()
      await rm(root, { recursive: true, force: true })
    }
  }
}

async function testTheCardCarriesTheSameGateAsTheShortCode(): Promise<void> {
  const context = await createContext()
  try {
    const decisions = context.register(approvalRequest(context.root))
    await waitFor(() => context.gateway.sent.length === 1, "the approval card")

    const card = context.gateway.sent[0]
    assert.equal(card.kind, "approval")
    const rendered = JSON.stringify(card.content)
    // Which session is asking must survive into the card. A scheduler reminder
    // can reach someone bound elsewhere, and approving a write without knowing
    // whose task asked is exactly what the text prefix prevents.
    assert.ok(rendered.includes("快捷支付"), "the card names its thread")
    assert.ok(rendered.includes("config.ts"), "the card names the file")
    // The code is deliberately absent: a delivered card is answered by pressing
    // it, and the notice that carries the code is only sent when the card is
    // not. Both places printing it is what made one gate read as two messages.
    assert.ok(!rendered.includes("A1B2C3"), `the delivered card carries no short code: ${rendered}`)
    // What it must keep is the decision the click applies — the tag is the
    // capability, and it is still what routes a press back to this gate.
    assert.ok(rendered.includes(`${card.tag}:approve`), "the card keeps its decision tags")

    const receipt: RemoteImCardReceiptV1 = {
      schemaVersion: 1,
      receiptId: "receipt-1",
      interactionId: card.interactionId,
      tag: `${card.tag}:approve`,
      principalId: ROUTE.principalId,
      conversationKey: ROUTE.conversationKey,
      feedback: [],
      occurredAt: new Date().toISOString()
    }
    const router = new ImCardReceiptRouter({
      cards: context.cards,
      approvals: context.approvals,
      userInput: { resolveCardAnswers: async () => "unused" },
      events: context.events,
      warn: () => undefined
    })
    await router.handle(receipt)

    assert.equal(decisions.length, 1, "the click decided the request")
    assert.equal(decisions[0].type, "approve")
    assert.deepEqual(context.gateway.acknowledged, ["receipt-1"])
    await waitFor(() => context.gateway.updated.length >= 1, "the terminal card")
    assert.ok(
      JSON.stringify(context.gateway.updated[0].content).includes("已批准"),
      "the card shows the outcome"
    )
    console.log("PASS testTheCardCarriesTheSameGateAsTheShortCode")
  } finally {
    await context.dispose()
  }
}

async function testASecondClickFindsTheCodeAlreadySpent(): Promise<void> {
  const context = await createContext()
  try {
    context.register(approvalRequest(context.root))
    await waitFor(() => context.gateway.sent.length === 1, "the approval card")
    const card = context.gateway.sent[0]
    const router = new ImCardReceiptRouter({
      cards: context.cards,
      approvals: context.approvals,
      userInput: { resolveCardAnswers: async () => "unused" },
      events: context.events,
      warn: () => undefined
    })
    const receipt = (receiptId: string): RemoteImCardReceiptV1 => ({
      schemaVersion: 1,
      receiptId,
      interactionId: card.interactionId,
      tag: `${card.tag}:approve`,
      principalId: ROUTE.principalId,
      conversationKey: ROUTE.conversationKey,
      feedback: [],
      occurredAt: new Date().toISOString()
    })
    await router.handle(receipt("receipt-1"))
    // A distinct receipt id is a genuine second click, not a platform retry:
    // it must be refused by the spent short code rather than deduplicated.
    await router.handle(receipt("receipt-2"))

    const replies = context.events
      .listOutbox()
      .filter((row) => row.deliveryId === "card-receipt:receipt-2")
      .map((row) => row.content)
      .join("\n")
    assert.ok(replies.length > 0, "the second click still gets an answer")
    // Either refusal is correct: the short code is spent, or the interaction was
    // released with it. What must never appear is a second applied decision.
    assert.ok(
      replies.includes("已使用") || replies.includes("失效"),
      `the second click is refused, got: ${replies}`
    )
    assert.ok(
      !replies.includes("已从招乎"),
      `the second click must not decide again, got: ${replies}`
    )
    console.log("PASS testASecondClickFindsTheCodeAlreadySpent")
  } finally {
    await context.dispose()
  }
}

async function testAClickFromAnotherPrincipalIsRefused(): Promise<void> {
  const context = await createContext()
  try {
    const decisions = context.register(approvalRequest(context.root))
    await waitFor(() => context.gateway.sent.length === 1, "the approval card")
    const card = context.gateway.sent[0]
    const router = new ImCardReceiptRouter({
      cards: context.cards,
      approvals: context.approvals,
      userInput: { resolveCardAnswers: async () => "unused" },
      events: context.events,
      warn: () => undefined
    })
    // The webhook behind this receipt is authenticated by source IP alone, so
    // the tag is a bearer capability and this ownership check is the only
    // thing standing between a real user and someone else's approval.
    await router.handle({
      schemaVersion: 1,
      receiptId: "receipt-x",
      interactionId: card.interactionId,
      tag: `${card.tag}:approve`,
      principalId: "principal-2",
      conversationKey: ROUTE.conversationKey,
      feedback: [],
      occurredAt: new Date().toISOString()
    })
    assert.equal(decisions.length, 0, "a foreign principal decided nothing")
    // The approval service checks ownership too, so assert on the router's own
    // wording: otherwise this passes even with the router's check deleted and
    // stops guarding the user-input path, which has no second line of defence.
    const replies = context.events
      .listOutbox()
      .filter((row) => row.deliveryId === "card-receipt:receipt-x")
      .map((row) => row.content)
      .join("\n")
    assert.ok(
      replies.includes("这张卡片不属于当前招乎会话"),
      `the router refused it before reaching a service, got: ${replies}`
    )
    console.log("PASS testAClickFromAnotherPrincipalIsRefused")
  } finally {
    await context.dispose()
  }
}

async function testAClickOnAForgottenCardIsExplainedNotSwallowed(): Promise<void> {
  const context = await createContext()
  try {
    const router = new ImCardReceiptRouter({
      cards: context.cards,
      approvals: context.approvals,
      userInput: { resolveCardAnswers: async () => "unused" },
      events: context.events,
      warn: () => undefined
    })
    // Cards live in the chat history forever; the runs they gate do not.
    await router.handle({
      schemaVersion: 1,
      receiptId: "receipt-old",
      interactionId: "interaction-gone",
      tag: "a".repeat(32),
      principalId: ROUTE.principalId,
      conversationKey: ROUTE.conversationKey,
      feedback: [],
      occurredAt: new Date().toISOString()
    })
    const replies = context.events
      .listOutbox()
      .filter((row) => row.deliveryId === "card-receipt:receipt-old")
      .map((row) => row.content)
      .join("\n")
    // The desktop cannot see whether the request is still waiting — only that it
    // no longer tracks this card — so the answer must not claim the gate ended,
    // and must point at the short code that can still answer it.
    assert.ok(replies.includes("失效"), `the stale click is explained, got: ${replies}`)
    assert.ok(replies.includes("短码"), `the stale click keeps a way out, got: ${replies}`)
    assert.ok(
      !replies.includes("已经结束"),
      `an approval never times out; the desktop must not declare it over, got: ${replies}`
    )
    assert.deepEqual(context.gateway.acknowledged, ["receipt-old"])
    console.log("PASS testAClickOnAForgottenCardIsExplainedNotSwallowed")
  } finally {
    await context.dispose()
  }
}

async function testAnUnsendableCardLeavesTheShortCodeWorking(): Promise<void> {
  const context = await createContext()
  try {
    context.gateway.accept = false
    const decisions = context.register(approvalRequest(context.root))
    await waitFor(() => context.gateway.sent.length === 1, "the attempted card")
    // The card is attempted first now, so the notice it falls back to arrives
    // after it — which is the whole point of waiting for the outbox here rather
    // than reading it the moment the send is observed.
    await waitFor(
      () => context.events.listOutbox().some((row) => row.deliveryId === "approval-request:req-1"),
      "the fallback notice"
    )
    // The gate is still answerable: no interaction is retained, and the refused
    // card earned the full notice rather than the shortened one.
    assert.equal(context.interactions.list().length, 0, "a refused card is not retained")
    assert.equal(decisions.length, 0, "nothing was decided by the failure")
    const text = context.events
      .listOutbox()
      .filter((row) => row.deliveryId === "approval-request:req-1")
      .map((row) => row.content)
      .join("\n")
    assert.ok(text.includes("/批准 A1B2C3"), "the short code still reached the reader")
    // Not just the code: with no card to read, the notice has to carry what is
    // being approved, or the reader can only answer blind.
    assert.ok(text.includes("config.ts"), `the refused card must fall back to the detail: ${text}`)
    assert.ok(
      !text.includes("详情见上方卡片"),
      `a card that was refused must not be pointed at: ${text}`
    )
    console.log("PASS testAnUnsendableCardLeavesTheShortCodeWorking")
  } finally {
    await context.dispose()
  }
}

function testTheQuestionFormMirrorsTheTextEscapeHatch(): void {
  const content = buildQuestionCard({
    targetLabel: "快捷支付",
    questions: [
      {
        key: "q0",
        header: "分支",
        question: "合到哪个分支？",
        options: [{ label: "main" }, { label: "release" }]
      },
      {
        key: "q1",
        header: "范围",
        question: "只改前端吗？",
        options: [{ label: "是" }, { label: "否" }],
        answered: true,
        answeredLabel: "是"
      }
    ],
    tag: "b".repeat(32),
    fallbackCommand: "/回答 A1B2C3 <编号>"
  })
  const interactive = content.find((component) => component.type === "interactive")
  assert.ok(interactive, "the form renders an interactive component")
  const controls = interactive.inputControlArray as Array<Record<string, unknown>>
  const keys = controls.map((control) => control.feedbackKey)
  // Every text question accepts `其他 <回答>`, so a form without a free-text
  // control would be strictly weaker than the short code it replaces.
  assert.deepEqual(keys, ["q0", `q0${QUESTION_OTHER_SUFFIX}`])
  assert.ok(!keys.includes("q1"), "a question already answered by short code is not offered again")
  console.log("PASS testTheQuestionFormMirrorsTheTextEscapeHatch")
}

/**
 * A refused submit must leave the form usable.
 *
 * The desktop rejects a submit for things the client cannot check — an invalid
 * multi-choice number, a request already answered from the desktop, remote answering
 * switched off — and answers with a message, not by replacing the card. Under
 * `multiSubmit`'s default of 单次 that first refusal spends the form, so the
 * reader who most needs it is the one who loses it.
 *
 * The component id is pinned alongside it because it is not retrofittable:
 * partUpdate is the only way to change a live form (`update-custom-card` does
 * not whitelist `interactive`) and it addresses components by an id the card
 * had to carry when it was sent.
 */
function testARefusedSubmitLeavesTheFormUsable(): void {
  const content = buildQuestionCard({
    targetLabel: "快捷支付",
    questions: [
      {
        key: "q0",
        header: "分支",
        question: "合到哪个分支？",
        options: [{ label: "main" }, { label: "release" }]
      }
    ],
    tag: "d".repeat(32),
    fallbackCommand: "/回答 A1B2C3 <编号>"
  })
  const interactive = content.find((component) => component.type === "interactive")
  assert.ok(interactive, "the form renders an interactive component")
  assert.equal(
    interactive.multiSubmit,
    1,
    "the form must accept more than one submit — the desktop can refuse the first"
  )
  assert.ok(
    typeof interactive.id === "string" && interactive.id.length > 0,
    "the form must carry a component id, the only handle partUpdate can address"
  )

  // iOS reads fixLine and ignores minLine/maxLine; every other client does the
  // reverse. Sending one set only makes the box single-line on half the fleet.
  const controls = interactive.inputControlArray as Array<Record<string, unknown>>
  const other = controls.find((control) => String(control.feedbackKey).endsWith("__other"))
  assert.ok(other, "the free-text control is still there")
  for (const field of ["minLine", "maxLine", "fixLine"]) {
    const value = other[field]
    assert.ok(
      typeof value === "number" && value >= 1 && value <= 10,
      `${field} must be a line count within the platform's 1-10 range, got ${String(value)}`
    )
  }
  console.log("PASS testARefusedSubmitLeavesTheFormUsable")
}

/**
 * A kv row's `value` is a list of objects, never a list of strings.
 *
 * This is pinned because getting it wrong fails silently in the worst way: the
 * send API answers code=0 with a message id, the gateway records the card as
 * SENT, and the client renders an empty bubble — no error anywhere in our logs
 * or the platform's. Every card builder emits a kv, so one wrong helper blanked
 * all five at once. Verified against the real client: a string list renders
 * nothing, an object list renders the row.
 */
function testEveryKvRowIsShapedTheWayTheClientParses(): void {
  const cards: Array<[string, CardComponent[]]> = [
    [
      "approval",
      buildApprovalCard({
        targetLabel: "会话：你好",
        operation: "写文件",
        detail: "src/a.ts",
        tag: "tag",
        allowedDecisions: ["approve", "reject"],
        fallbackCommands: "/批准 ABC123 或 /拒绝 ABC123"
      })
    ],
    [
      "resolved",
      buildResolvedCard({
        targetLabel: "会话：你好",
        operation: "写文件",
        outcome: "已批准",
        outcomeStyle: "approved"
      })
    ],
    [
      "question",
      buildQuestionCard({
        targetLabel: "会话：你好",
        tag: "tag",
        fallbackCommand: "/回答 ABC123 <编号>",
        questions: [
          {
            key: "q0",
            header: "标题",
            question: "问题？",
            options: [{ label: "甲" }, { label: "乙" }]
          },
          // A header that already ends in a colon must not collect a second —
          // these come from model output, not from a fixed vocabulary.
          { key: "q1", header: "已答：", question: "问题？", options: [], answered: true }
        ]
      })
    ],
    [
      "answered",
      buildAnsweredCard({
        targetLabel: "会话：你好",
        answers: [{ header: "标题", answer: "甲" }],
        outcome: "已回答"
      })
    ],
    [
      "human gate",
      buildHumanGateCard({
        projectName: "支付项目",
        featureName: "快捷支付",
        threadTitle: "实现会话",
        message: "请检查阶段产物",
        tag: "tag"
      })
    ],
    [
      "biz retry",
      buildBizRetryCard({
        projectName: "支付项目",
        featureName: "快捷支付",
        threadTitle: "实现会话",
        reason: "业务状态未推进",
        stageName: "开发",
        stageStatus: "in_progress",
        contextUsage: "42%",
        assistantTail: "等待用户决定",
        nextActionText: "可创建新会话继续",
        tag: "tag"
      })
    ],
    [
      "harness resolved",
      buildHarnessDecisionResolvedCard({
        kind: "human_gate",
        projectName: "支付项目",
        featureName: "快捷支付",
        threadTitle: "实现会话",
        outcome: "已批准（桌面）",
        outcomeStyle: "approved"
      })
    ],
    ["expired", buildExpiredCard("approval", "会话：你好")]
  ]

  for (const [name, components] of cards) {
    const kvComponents = components.filter((component) => component.type === "kv")
    assert.ok(kvComponents.length > 0, `${name} card is expected to carry a kv component`)
    for (const kv of kvComponents) {
      const rows = kv.list as ReadonlyArray<{ title: unknown; value: unknown }>
      assert.ok(
        Array.isArray(rows) && rows.length > 0,
        `${name}: kv.list must be a non-empty array`
      )
      for (const row of rows) {
        assert.equal(typeof row.title, "string", `${name}: kv row title must be a string`)
        // The client puts nothing between key and value, so the key carries the
        // separator — without it the row reads 「已答题要」. Exactly one colon:
        // a header that already ends in one must not collect a second.
        assert.match(
          row.title as string,
          /[^：:][：:]$/u,
          `${name}: kv row title must end in exactly one colon`
        )
        assert.ok(Array.isArray(row.value), `${name}: kv row value must be an array`)
        for (const entry of row.value as unknown[]) {
          assert.ok(
            entry !== null && typeof entry === "object" && !Array.isArray(entry),
            `${name}: kv value entries must be objects — a bare string blanks the whole card`
          )
          assert.equal(
            typeof (entry as { content?: unknown }).content,
            "string",
            `${name}: kv value entries must carry a string content`
          )
        }
      }
    }
  }
  console.log("PASS testEveryKvRowIsShapedTheWayTheClientParses")
}

/**
 * Every card that waits on the reader says what to do when it is cut short,
 * and says it where the cut does not reach.
 *
 * Only the reader can see that the client shortened a card, so the pointer to
 * /文字模式 has to be on the card itself — directly under the header of title,
 * status and source, because everything after that is body, and the body is
 * what runs long. A finished card goes without: its request is over, and the
 * switch would re-send nothing for it.
 */
function testEveryPendingCardPointsAtTextModeAboveItsBody(): void {
  const isHint = (component: CardComponent): boolean =>
    component.type === "content" &&
    (component.list as ReadonlyArray<{ content: string }>).some(
      (line) => line.content === IM_CARD_TEXT_MODE_HINT
    )
  const context = { projectName: "支付项目", featureName: "快捷支付", threadTitle: "实现会话" }
  const pending: Array<[string, CardComponent[]]> = [
    [
      "approval",
      buildApprovalCard({
        targetLabel: "会话：你好",
        operation: "写文件",
        detail: "src/a.ts",
        tag: "tag",
        allowedDecisions: ["approve", "reject"]
      })
    ],
    [
      "question",
      buildQuestionCard({
        targetLabel: "会话：你好",
        tag: "tag",
        questions: [
          { key: "q0", header: "标题", question: "问题？", options: [{ label: "甲" }] },
          // Answered rows are body too; the pointer stays above them.
          { key: "q1", header: "已答", question: "问题？", options: [], answered: true }
        ]
      })
    ],
    ["human gate", buildHumanGateCard({ ...context, message: "请检查阶段产物", tag: "tag" })],
    [
      "biz retry",
      buildBizRetryCard({
        ...context,
        reason: "业务状态未推进",
        stageName: "开发",
        stageStatus: "in_progress",
        contextUsage: "42%",
        assistantTail: "等待用户决定",
        nextActionText: "可创建新会话继续",
        tag: "tag"
      })
    ]
  ]
  for (const [name, components] of pending) {
    assert.equal(components.filter(isHint).length, 1, `${name}: point at /文字模式 exactly once`)
    assert.deepEqual(
      components.slice(0, components.findIndex(isHint)).map((component) => component.type),
      ["title", "status", "kv"],
      `${name}: the pointer must sit right under the header, above anything that runs long`
    )
  }

  const finished: Array<[string, CardComponent[]]> = [
    [
      "resolved",
      buildResolvedCard({
        targetLabel: "会话：你好",
        operation: "写文件",
        outcome: "已批准",
        outcomeStyle: "approved"
      })
    ],
    [
      "answered",
      buildAnsweredCard({
        targetLabel: "会话：你好",
        answers: [{ header: "标题", answer: "甲" }],
        outcome: "已回答"
      })
    ],
    [
      "harness resolved",
      buildHarnessDecisionResolvedCard({
        ...context,
        kind: "biz_retry",
        outcome: "已停止托管（招乎）",
        outcomeStyle: "neutral"
      })
    ],
    ["expired", buildExpiredCard("approval", "会话：你好")],
    ["bound", buildBoundCard({ targetLabel: "会话：你好", outcome: "已切换" })]
  ]
  for (const [name, components] of finished) {
    assert.ok(!components.some(isHint), `${name}: nothing on a finished card is re-sent`)
  }
  console.log("PASS testEveryPendingCardPointsAtTextModeAboveItsBody")
}

/**
 * The target list's option values are the numbers the text list prints.
 *
 * That equality is the whole safety story for this card: a submit is resolved
 * by handing the value to the same selection context `/绑定 <编号>` uses, so a
 * value that is anything other than the printed index would either bind the
 * wrong target or fail. Nothing else about the card is authorization.
 */
function testTheTargetListOffersExactlyThePrintedNumbers(): void {
  const targets = [
    { index: 1, label: "重构登录", kindLabel: "普通会话" },
    { index: 2, label: "支付/对账", kindLabel: "项目会话" },
    { index: 3, label: "支付 / 收银台", kindLabel: "特性，可创建新会话" }
  ]
  const components = buildTargetBindCard({
    currentLabel: "收件箱",
    targets,
    modeChoices: [
      { label: "跟随特性配置", value: TARGET_BIND_MODE_INHERIT },
      { label: "Team", value: "team" }
    ],
    tag: "tag",
    fallbackCommand: "/绑定 <编号>"
  })

  const interactive = components.find((component) => component.type === "interactive")
  assert.ok(interactive, "the target list renders an interactive component")
  const controls = interactive.inputControlArray as ReadonlyArray<Record<string, unknown>>
  const target = controls.find((control) => control.feedbackKey === TARGET_BIND_TARGET_KEY)
  assert.ok(target, "the form must carry the target control")

  const options = target.optionArray as ReadonlyArray<{ text: string; value: string }>
  assert.deepEqual(
    options.map((option) => option.value),
    ["1", "2", "3"],
    "option values are the printed 1-based indexes, never grant ids or array offsets"
  )
  for (const [position, option] of options.entries()) {
    assert.ok(
      option.text.startsWith(`${position + 1}. `),
      `option text must show the same number it submits: ${option.text}`
    )
  }

  // Picking a target is the point of the card, so it is the one required
  // control; a submit with nothing chosen would otherwise reach the desktop
  // only to be refused there.
  assert.equal(target.required, true, "the target control must be required")

  const mode = controls.find((control) => control.feedbackKey === TARGET_BIND_MODE_KEY)
  assert.ok(mode, "the mode control is offered when the list can create a session")
  assert.equal(mode.required, false, "a mode must stay optional — omitting it is meaningful")
  assert.equal(mode.promptText, "请选择", "the explanation must not be hidden in a clipped placeholder")
  const body = components.filter((component) => component.type === "content")
    .flatMap((component) => (component.list as Array<{ content: string }>).map((line) => line.content)).join("\n")
  assert(body.includes("/文字模式 开，再发送 /会话"), "target cards explain the full text fallback")
  assert(body.includes("仅在特性下新建时生效，已有会话请忽略"), "the mode scope is readable outside the selector")

  // Nothing in the list creates a session, so a mode control would be a field
  // whose every use the typed path refuses.
  const withoutFeature = buildTargetBindCard({
    currentLabel: "收件箱",
    targets: targets.slice(0, 2),
    modeChoices: [],
    tag: "tag",
    fallbackCommand: "/绑定 <编号>"
  })
  const plainControls = (
    withoutFeature.find((component) => component.type === "interactive") as Record<string, unknown>
  ).inputControlArray as ReadonlyArray<Record<string, unknown>>
  assert.equal(plainControls.length, 1, "no session can be created, so no mode is offered")
  console.log("PASS testTheTargetListOffersExactlyThePrintedNumbers")
}

function testEveryBuiltCardSatisfiesTheContract(): void {
  const approval = buildApprovalCard({
    targetLabel: "快捷支付",
    operation: "edit_file",
    detail: "写入 src/config.ts",
    tag: "c".repeat(32),
    allowedDecisions: ["approve", "reject"],
    fallbackCommands: "/批准 A1B2C3   或   /拒绝 A1B2C3"
  })
  assertRemoteImCardSendV1({
    schemaVersion: 1,
    interactionId: "interaction-1",
    conversationKey: ROUTE.conversationKey,
    idempotencyKey: "idem-1",
    tag: "c".repeat(32),
    kind: "approval",
    content: approval
  })

  // The question card too, and specifically after gaining `id`, `multiSubmit`
  // and the line hints: every one of those is a field the validator had never
  // seen on a card before.
  const sendQuestions = (questions: Parameters<typeof buildQuestionCard>[0]["questions"]): void => {
    assertRemoteImCardSendV1({
      schemaVersion: 1,
      interactionId: "interaction-2",
      conversationKey: ROUTE.conversationKey,
      idempotencyKey: "idem-2",
      tag: "e".repeat(32),
      kind: "user_input",
      content: buildQuestionCard({
        targetLabel: "快捷支付",
        questions,
        tag: "e".repeat(32),
        fallbackCommand: "/回答 A1B2C3 <编号>"
      })
    })
  }
  sendQuestions([
    {
      key: "q0",
      header: "分支",
      question: "合到哪个分支？",
      options: [
        { label: "main", description: "直接进主干，改动小且已验证时用" },
        { label: "release", description: "走发布分支，需要回归测试" }
      ]
    }
  ])

  for (const [kind, content] of [
    [
      "human_gate",
      buildHumanGateCard({
        projectName: "支付项目",
        featureName: "快捷支付",
        threadTitle: "实现会话",
        message: "请检查阶段产物",
        tag: "h".repeat(32)
      })
    ],
    [
      "biz_retry",
      buildBizRetryCard({
        projectName: "支付项目",
        featureName: "快捷支付",
        threadTitle: "实现会话",
        reason: "业务状态未推进",
        stageName: "开发",
        stageStatus: "in_progress",
        contextUsage: "42%",
        assistantTail: "等待用户决定",
        nextActionText: "可创建新会话继续",
        tag: "i".repeat(32)
      })
    ]
  ] as const) {
    assertRemoteImCardSendV1({
      schemaVersion: 1,
      interactionId: `interaction-${kind}`,
      conversationKey: ROUTE.conversationKey,
      idempotencyKey: `idem-${kind}`,
      tag: kind === "human_gate" ? "h".repeat(32) : "i".repeat(32),
      kind,
      content
    })
  }

  // Zhaohu 6.22 shows 30 controls, and the tool caps questions at 10 — two per
  // question, so the count is never the binding limit. Size is: 10 questions
  // with five fully-described options each is past the 15000-character cap.
  // That must fail here, in the builder's own validator, because `publish`
  // catches it and the reader keeps the text notice; a card that only the
  // gateway refuses costs a round trip to reach the same place.
  assert.throws(
    () =>
      sendQuestions(
        Array.from({ length: 10 }, (_unused, index) => ({
          key: `q${index}`,
          header: "题".repeat(12),
          question: "问".repeat(500),
          options: Array.from({ length: 5 }, () => ({
            label: "选".repeat(80),
            description: "述".repeat(240)
          }))
        }))
      ),
    /15000/u,
    "the largest form the question tool can ask for must be refused locally, not sent"
  )
  console.log("PASS testEveryBuiltCardSatisfiesTheContract")
}

async function testProjectDecisionReceiptsUseTheirExistingAdapters(): Promise<void> {
  const interactions = new ImCardInteractionStore(
    (() => {
      let sequence = 0
      return () => `project-interaction-${++sequence}`
    })()
  )
  const gateway = new RecordingGateway()
  const cards = new ImCardPublisher({
    gateway: gateway as never,
    interactions,
    isThreadLive: () => true,
    warn: () => undefined
  })
  const humanCalls: unknown[] = []
  const bizCalls: unknown[] = []
  const replies: Array<{ deliveryId: string; text: string }> = []
  const human = interactions.register({
    kind: "human_gate",
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "gate-1",
    targetLabel: "特性：快捷支付"
  })
  const rejectedHuman = interactions.register({
    kind: "human_gate",
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "gate-2",
    targetLabel: "特性：快捷支付"
  })
  const failedHuman = interactions.register({
    kind: "human_gate",
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "gate-3",
    targetLabel: "特性：快捷支付"
  })
  const retry = interactions.register({
    kind: "biz_retry",
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "retry-1",
    targetLabel: "特性：快捷支付"
  })
  const failedRetry = interactions.register({
    kind: "biz_retry",
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "retry-2",
    targetLabel: "特性：快捷支付"
  })
  const router = new ImCardReceiptRouter({
    cards,
    approvals: { resolveCardClick: async () => "unused" },
    userInput: { resolveCardAnswers: async () => "unused" },
    humanGates: {
      resolveCardDecision: async (input) => {
        humanCalls.push(input)
        return input.notificationId === "gate-3" ? "该决策已处理或当前渠道已失效。" : null
      }
    },
    managedBizRetries: {
      resolveCardDecision: async (input) => {
        bizCalls.push(input)
        return input.notificationId === "retry-2" ? "该决策已处理或当前渠道已失效。" : null
      }
    },
    events: {
      enqueueProactiveReplies: async (rows) => {
        replies.push(
          ...rows.map((row) => ({ deliveryId: row.deliveryId, text: row.message.content }))
        )
        return []
      }
    },
    warn: () => undefined
  })

  await router.handle({
    schemaVersion: 1,
    receiptId: "receipt-human-gate",
    interactionId: human.interactionId,
    kind: "human_gate",
    tag: `${human.tag}:approve`,
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [],
    occurredAt: new Date().toISOString()
  })
  await router.handle({
    schemaVersion: 1,
    receiptId: "receipt-human-gate-reject",
    interactionId: rejectedHuman.interactionId,
    kind: "human_gate",
    tag: `${rejectedHuman.tag}:reject`,
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [],
    occurredAt: new Date().toISOString()
  })
  await router.handle({
    schemaVersion: 1,
    receiptId: "receipt-human-gate-failed",
    interactionId: failedHuman.interactionId,
    kind: "human_gate",
    tag: `${failedHuman.tag}:approve`,
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [],
    occurredAt: new Date().toISOString()
  })
  await router.handle({
    schemaVersion: 1,
    receiptId: "receipt-biz-retry",
    interactionId: retry.interactionId,
    kind: "biz_retry",
    tag: retry.tag,
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [
      { key: BIZ_RETRY_CHOICE_KEY, value: "continue" },
      { key: BIZ_RETRY_MESSAGE_KEY, value: "继续修复测试" }
    ],
    occurredAt: new Date().toISOString()
  })
  await router.handle({
    schemaVersion: 1,
    receiptId: "receipt-biz-retry-failed",
    interactionId: failedRetry.interactionId,
    kind: "biz_retry",
    tag: failedRetry.tag,
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [{ key: BIZ_RETRY_CHOICE_KEY, value: "stop" }],
    occurredAt: new Date().toISOString()
  })
  await router.handle({
    schemaVersion: 1,
    receiptId: "receipt-biz-retry-invalid-message",
    interactionId: retry.interactionId,
    kind: "biz_retry",
    tag: retry.tag,
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [
      { key: BIZ_RETRY_CHOICE_KEY, value: "stop" },
      { key: BIZ_RETRY_MESSAGE_KEY, value: "这条消息不能随停止操作提交" }
    ],
    occurredAt: new Date().toISOString()
  })

  assert.deepEqual(humanCalls, [
    { ...ROUTE, notificationId: "gate-1", decision: "approve" },
    { ...ROUTE, notificationId: "gate-2", decision: "reject" },
    { ...ROUTE, notificationId: "gate-3", decision: "approve" }
  ])
  assert.deepEqual(gateway.acknowledged.slice(0, 3), [
    "receipt-human-gate",
    "receipt-human-gate-reject",
    "receipt-human-gate-failed"
  ])
  assert.ok(replies.some((reply) => reply.text.includes("该决策已处理或当前渠道已失效")))
  assert.ok(!replies.some((reply) => reply.deliveryId === "card-receipt:receipt-human-gate"))
  assert.ok(!replies.some((reply) => reply.deliveryId === "card-receipt:receipt-human-gate-reject"))
  assert.ok(!replies.some((reply) => reply.deliveryId === "card-receipt:receipt-biz-retry"))
  assert.ok(replies.some((reply) => reply.deliveryId === "card-receipt:receipt-biz-retry-failed"))
  assert.ok(
    replies.some((reply) => reply.deliveryId === "card-receipt:receipt-biz-retry-invalid-message")
  )
  assert.deepEqual(bizCalls, [
    {
      notificationId: "retry-1",
      choice: "continue",
      message: "继续修复测试",
      principalId: ROUTE.principalId,
      conversationKey: ROUTE.conversationKey
    },
    {
      notificationId: "retry-2",
      choice: "stop",
      principalId: ROUTE.principalId,
      conversationKey: ROUTE.conversationKey
    }
  ])
  console.log("PASS testProjectDecisionReceiptsUseTheirExistingAdapters")
}

/**
 * The gateway sends what an unresolved click actually looks like: no
 * interaction, no route. Rejecting that shape closed the socket, and because an
 * unacknowledged receipt is redelivered, the connection cycled for as long as
 * the receipt existed — taking every approval, reply and permit with it.
 */
function testAnUnresolvedReceiptIsAValidPayload(): void {
  assertRemoteImCardReceiptV1({
    schemaVersion: 1,
    receiptId: "receipt-unresolved",
    interactionId: null,
    conversationKey: null,
    kind: null,
    tag: "u".repeat(32),
    principalId: ROUTE.principalId,
    feedback: [],
    occurredAt: new Date().toISOString()
  })
  assertRemoteImCardReceiptV1({
    schemaVersion: 1,
    receiptId: "receipt-omitted",
    tag: "v".repeat(32),
    principalId: ROUTE.principalId,
    feedback: [],
    occurredAt: new Date().toISOString()
  })
  console.log("PASS testAnUnresolvedReceiptIsAValidPayload")
}

/**
 * A click on a card the desktop has forgotten must actually close it. The close
 * used to run through `resolve`, which starts by claiming a version from the
 * in-memory store — and the only way to reach this path is for the interaction
 * to be absent from that store, so it returned before reaching the gateway.
 */
function approvalCardInput() {
  return {
    kind: "approval" as const,
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "A1B2C3",
    targetLabel: "会话：桌面会话",
    build: (tag: string) =>
      buildApprovalCard({
        targetLabel: "会话：桌面会话",
        operation: "写入文件",
        detail: "写入文件：src/billing.ts",
        tag,
        allowedDecisions: ["approve", "reject"]
      })
  }
}

/**
 * Text mode is the publisher answering null before any card exists — nothing
 * registered, nothing sent — which every caller already reads as "send the
 * text notice". That is the whole mechanism, for all five kinds at once.
 */
async function testTextModeSendsNoCard(): Promise<void> {
  const gateway = new RecordingGateway()
  const interactions = new ImCardInteractionStore()
  let textMode = true
  const publisher = new ImCardPublisher({
    gateway: gateway as never,
    interactions,
    isThreadLive: () => true,
    usesTextReplies: () => textMode,
    warn: () => undefined
  })
  assert.equal(await publisher.publish(approvalCardInput()), null)
  assert.equal(gateway.sent.length, 0, "text mode sends no card")
  assert.equal(interactions.list().length, 0, "and registers none: there is nothing to address")

  textMode = false
  assert.notEqual(await publisher.publish(approvalCardInput()), null)
  assert.equal(gateway.sent.length, 1, "switching back needs nothing but the mode")
  console.log("PASS testTextModeSendsNoCard")
}

/** An unreadable preference reads as the default. The reader keeps the card. */
async function testAnUnreadableReplyModeStillSendsTheCard(): Promise<void> {
  const gateway = new RecordingGateway()
  const warnings: string[] = []
  const publisher = new ImCardPublisher({
    gateway: gateway as never,
    interactions: new ImCardInteractionStore(),
    isThreadLive: () => true,
    usesTextReplies: () => {
      throw new Error("database closed")
    },
    warn: (message) => warnings.push(message)
  })
  assert.notEqual(await publisher.publish(approvalCardInput()), null)
  assert.equal(gateway.sent.length, 1)
  assert(
    warnings.some((message) => message.includes("reply mode")),
    warnings.join("\n")
  )
  console.log("PASS testAnUnreadableReplyModeStillSendsTheCard")
}

function withheldNotice(id: string, conversationKey = ROUTE.conversationKey): RemoteImReplyV1[] {
  return buildImProactiveReplies({
    deliveryId: `human-gate:${id}`,
    conversationKey,
    text: `【项目模式需要审批】${id}\n/门禁批准 CODE-${id}`
  })
}

function recordingOutbox() {
  const outbox = {
    enqueued: [] as string[],
    failed: [] as string[],
    throwNext: false,
    async enqueueProactiveReplies(replies: readonly RemoteImReplyV1[]) {
      if (outbox.throwNext) {
        outbox.throwNext = false
        throw new Error("disk full")
      }
      outbox.enqueued.push(replies[0]!.deliveryId)
      return replies.map((reply) => ({ outboxId: `${reply.deliveryId}:${reply.segment.index}` }))
    },
    async markOutboxFailed(outboxId: string, reasonCode: string) {
      outbox.failed.push(`${outboxId}:${reasonCode}`)
    }
  }
  return outbox
}

/**
 * The shared store behind the Human Gate and Biz Retry adapters: each notice
 * goes out once, only for the conversation that switched, and never for a gate
 * that has closed.
 */
async function testWithheldNoticesGoOutOnceForTheirOwnConversation(): Promise<void> {
  const notices = new ImWithheldTextNotices()
  const outbox = recordingOutbox()
  const open = new Set(["gate-1", "gate-2", "gate-elsewhere"])
  notices.withhold("gate-1", withheldNotice("gate-1"))
  notices.withhold("gate-closed", withheldNotice("gate-closed"))
  notices.withhold("gate-2", withheldNotice("gate-2"))
  notices.withhold("gate-elsewhere", withheldNotice("gate-elsewhere", "conversation-other"))
  notices.withhold("gate-forgotten", withheldNotice("gate-forgotten"))
  notices.forget("gate-forgotten")
  const resend = (conversationKey: string) =>
    notices.resend({
      conversationKey,
      isOpen: (id) => open.has(id),
      closedReasonCode: "HUMAN_GATE_ALREADY_RESOLVED",
      warn: () => undefined,
      events: outbox as never
    })

  assert.deepEqual(await resend(ROUTE.conversationKey), { resent: 2, failed: 0 })
  assert.deepEqual(outbox.enqueued, ["human-gate:gate-1", "human-gate:gate-2"])
  assert.deepEqual(await resend(ROUTE.conversationKey), { resent: 0, failed: 0 }, "once")
  assert.deepEqual(
    await resend("conversation-other"),
    { resent: 1, failed: 0 },
    "another conversation's notice waits for its own switch"
  )
  console.log("PASS testWithheldNoticesGoOutOnceForTheirOwnConversation")
}

/** A gate decided while its notice was being queued must not arrive looking open. */
async function testANoticeWhoseGateClosesMidwayIsWithdrawn(): Promise<void> {
  const notices = new ImWithheldTextNotices()
  const outbox = recordingOutbox()
  let checks = 0
  notices.withhold("gate-racing", withheldNotice("gate-racing"))
  const result = await notices.resend({
    conversationKey: ROUTE.conversationKey,
    // Open when checked before queueing, closed by the time it is checked after.
    isOpen: () => (checks += 1) === 1,
    closedReasonCode: "HUMAN_GATE_ALREADY_RESOLVED",
    warn: () => undefined,
    events: outbox as never
  })
  assert.deepEqual(result, { resent: 0, failed: 0 })
  assert.deepEqual(outbox.failed, ["human-gate:gate-racing:0:HUMAN_GATE_ALREADY_RESOLVED"])
  console.log("PASS testANoticeWhoseGateClosesMidwayIsWithdrawn")
}

/** A failed resend is counted, so the reply can say so, and kept for the next try. */
async function testAFailedResendIsKeptForTheNextTry(): Promise<void> {
  const notices = new ImWithheldTextNotices()
  const outbox = recordingOutbox()
  notices.withhold("gate-1", withheldNotice("gate-1"))
  const resend = () =>
    notices.resend({
      conversationKey: ROUTE.conversationKey,
      isOpen: () => true,
      closedReasonCode: "HUMAN_GATE_ALREADY_RESOLVED",
      warn: () => undefined,
      events: outbox as never
    })
  outbox.throwNext = true
  assert.deepEqual(await resend(), { resent: 0, failed: 1 })
  assert.deepEqual(await resend(), { resent: 1, failed: 0 }, "the next /文字模式 开 sends it")
  assert.deepEqual(outbox.enqueued, ["human-gate:gate-1"])
  console.log("PASS testAFailedResendIsKeptForTheNextTry")
}

async function testAForgottenCardIsActuallyClosed(): Promise<void> {
  const gateway = new RecordingGateway()
  const publisher = new ImCardPublisher({
    gateway: gateway as never,
    interactions: new ImCardInteractionStore(),
    isThreadLive: () => true,
    warn: () => undefined
  })
  const router = new ImCardReceiptRouter({
    cards: publisher,
    approvals: { resolveCardClick: async () => "unused" },
    userInput: { resolveCardAnswers: async () => "unused" },
    events: { enqueueProactiveReplies: async () => [] },
    warn: () => undefined
  })

  await router.handle({
    schemaVersion: 1,
    receiptId: "receipt-stale",
    interactionId: "interaction-long-gone",
    kind: "user_input",
    tag: "w".repeat(32),
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [],
    occurredAt: new Date().toISOString()
  })
  await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(gateway.updated.length, 1, "the stale card must be closed")
  assert.equal(gateway.updated[0]!.interactionId, "interaction-long-gone")
  assert.equal(
    gateway.updated[0]!.cardVersion,
    undefined,
    "a forgotten card cannot claim a version; the gateway assigns it"
  )
  const rendered = JSON.stringify(gateway.updated[0]!.content)
  assert(rendered.includes("已失效"), rendered)
  assert(
    rendered.includes("需要你的选择"),
    "a stale question card must not be closed with the approval title"
  )
  console.log("PASS testAForgottenCardIsActuallyClosed")
}

/**
 * The interaction is addressable from the moment it is registered, so a gate
 * resolved while its card is still being sent can still claim a version and
 * issue its terminal update.
 *
 * The transport half of this — that the client no longer refuses an overlapping
 * command — lives in im-gateway-ws-client.spec.ts, because the guard being
 * tested is in the real client and a stub gateway cannot show it.
 */
async function testAnUpdateDuringTheSendStillLands(): Promise<void> {
  const gateway = new RecordingGateway()
  let releaseSend: (() => void) | null = null
  const slowSend = new Promise<void>((resolve) => {
    releaseSend = resolve
  })
  const originalSend = gateway.sendCard.bind(gateway)
  gateway.sendCard = async (card) => {
    await slowSend
    return originalSend(card)
  }

  const interactions = new ImCardInteractionStore()
  const publisher = new ImCardPublisher({
    gateway: gateway as never,
    interactions,
    isThreadLive: () => true,
    warn: () => undefined
  })

  const publishing = publisher.publish({
    kind: "approval",
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "CODE01",
    targetLabel: "会话：桌面会话",
    build: (tag) =>
      buildApprovalCard({
        targetLabel: "会话：桌面会话",
        operation: "写入文件",
        detail: "src/a.ts",
        tag,
        allowedDecisions: ["approve", "reject"],
        fallbackCommands: "/批准 CODE01"
      })
  })

  // The desktop decides while the send is still in flight.
  const interaction = interactions.findByRequestRef("CODE01")
  assert(interaction, "the interaction must be addressable during the send")
  const resolving = publisher.resolve(interaction.interactionId, [
    { type: "title", content: "需要批准" },
    { type: "status", content: "已在桌面处理", style: 5 }
  ])

  releaseSend!()
  await publishing
  const updated = await resolving

  assert.equal(updated, true, "the terminal update must not be dropped as in-flight")
  assert.equal(gateway.sent.length, 1)
  assert.equal(gateway.updated.length, 1, "the card must end on the decision that resolved it")
  console.log("PASS testAnUpdateDuringTheSendStillLands")
}

/**
 * `kind` only chooses the wording on a closing card, but a receipt that fails
 * validation is dropped without being acknowledged — so it is redelivered
 * forever while its gate stays open. That is what made a casing mismatch on a
 * rendering hint fatal to every legitimate click.
 *
 * So the rule under test is that no value of `kind` can cost the click: the two
 * wire spellings are honoured, anything else is ignored. This cannot detect the
 * gateway drifting to another casing — that is a cross-repository fact and lives
 * in the gateway's own tools/check_card_kind_casing.py — it only guarantees the
 * drift stays survivable.
 */
function testAnUnknownKindNeverCostsTheClick(): void {
  const base = {
    schemaVersion: 1 as const,
    receiptId: "receipt-kind",
    interactionId: "interaction-1",
    tag: "k".repeat(32),
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [],
    occurredAt: new Date().toISOString()
  }
  for (const unknown of ["APPROVAL", "USER_INPUT", "something-new", ""]) {
    const receipt = { ...base, kind: unknown }
    assertRemoteImCardReceiptV1(receipt)
    assert.equal(
      (receipt as { kind?: string }).kind,
      undefined,
      "an unrecognised kind must be dropped, never allowed to reject the click"
    )
  }
  for (const wire of ["approval", "user_input"]) {
    const receipt = { ...base, kind: wire }
    assertRemoteImCardReceiptV1(receipt)
    assert.equal((receipt as { kind?: string }).kind, wire)
  }
  console.log("PASS testAnUnknownKindNeverCostsTheClick")
}

/**
 * A stale close must not paint over the card that recorded the decision. The
 * desktop releases an interaction as it writes that terminal card, so a click
 * arriving right afterwards resolves to nothing and asks the gateway to close a
 * card that was closed a moment ago.
 */
async function testAStaleCloseCannotOverwriteADecision(): Promise<void> {
  const gateway = new RecordingGateway()
  const interactions = new ImCardInteractionStore()
  const publisher = new ImCardPublisher({
    gateway: gateway as never,
    interactions,
    isThreadLive: () => true,
    warn: () => undefined
  })
  const router = new ImCardReceiptRouter({
    cards: publisher,
    approvals: { resolveCardClick: async () => "unused" },
    userInput: { resolveCardAnswers: async () => "unused" },
    events: { enqueueProactiveReplies: async () => [] },
    warn: () => undefined
  })

  const interaction = await publisher.publish({
    kind: "approval",
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "CODE02",
    targetLabel: "会话：桌面会话",
    build: (tag) =>
      buildApprovalCard({
        targetLabel: "会话：桌面会话",
        operation: "写入文件",
        detail: "src/a.ts",
        tag,
        allowedDecisions: ["approve", "reject"],
        fallbackCommands: "/批准 CODE02"
      })
  })
  assert(interaction)

  // The decision lands and releases the interaction.
  await publisher.resolve(interaction.interactionId, [
    { type: "title", content: "需要批准" },
    { type: "status", content: "已批准", style: 3 }
  ])
  // A click for the now-forgotten card arrives immediately afterwards.
  await router.handle({
    schemaVersion: 1,
    receiptId: "receipt-late",
    interactionId: interaction.interactionId,
    kind: "approval",
    tag: interaction.tag,
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [],
    occurredAt: new Date().toISOString()
  })
  await new Promise((resolve) => setTimeout(resolve, 10))

  const versionless = gateway.updated.filter((update) => update.cardVersion === undefined)
  assert.equal(versionless.length, 1, "the stale close is still attempted")
  assert.equal(
    versionless[0]!.cardVersion,
    undefined,
    "it cannot claim a version, so the gateway must be the one to refuse it"
  )
  // The gateway is the authority here: it drops a version-less update once the
  // card has been updated. Assert the desktop hands it what it needs to decide.
  const decision = gateway.updated.find((update) => update.cardVersion !== undefined)
  assert(decision, "the decision must have claimed a version")
  assert(JSON.stringify(decision.content).includes("已批准"))
  console.log("PASS testAStaleCloseCannotOverwriteADecision")
}

/**
 * A terminal card whose send was never confirmed must be re-sent. The
 * interaction is released before the send, so nothing else remembers it: losing
 * it here leaves a decided request showing live buttons, and the next press can
 * only mark the card dead — the real outcome is gone for good.
 */
async function testAnUnconfirmedClosureIsRetried(): Promise<void> {
  const gateway = new RecordingGateway()
  const interactions = new ImCardInteractionStore()
  const publisher = new ImCardPublisher({
    gateway: gateway as never,
    interactions,
    isThreadLive: () => true,
    warn: () => undefined
  })
  const interaction = interactions.register({
    kind: "approval",
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "CODE03",
    targetLabel: "会话：桌面会话"
  })

  const terminal = [
    { type: "title", content: "需要批准" },
    { type: "status", content: "已批准", style: 3 }
  ]
  gateway.updateOutcome = {
    state: "rejected",
    reasonCode: "GATEWAY_CARD_TIMEOUT",
    resultUnknown: true
  }
  assert.equal(await publisher.resolve(interaction.interactionId, terminal), false)
  assert.equal(gateway.updated.length, 0, "the card never reached the gateway")

  // The session comes back.
  gateway.updateOutcome = null
  await publisher.retryPendingClosures()
  assert.equal(gateway.updated.length, 1, "the unconfirmed closure must be re-sent")
  assert(JSON.stringify(gateway.updated[0]!.content).includes("已批准"))

  // And only once.
  await publisher.retryPendingClosures()
  assert.equal(gateway.updated.length, 1, "a confirmed closure is not re-sent")
  console.log("PASS testAnUnconfirmedClosureIsRetried")
}

/**
 * A click whose answer could not be stored must not be acknowledged: the
 * gateway would stop redelivering and the press would look to the reader like
 * it did nothing. The decision itself is applied exactly once even so.
 */
async function testAReceiptIsNotAcknowledgedUntilItsAnswerIsQueued(): Promise<void> {
  const gateway = new RecordingGateway()
  const interactions = new ImCardInteractionStore()
  const publisher = new ImCardPublisher({
    gateway: gateway as never,
    interactions,
    isThreadLive: () => true,
    warn: () => undefined
  })
  const interaction = interactions.register({
    kind: "approval",
    threadId: "thread-1",
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    requestRef: "CODE04",
    targetLabel: "会话：桌面会话"
  })

  let storageWorks = false
  let decisions = 0
  const router = new ImCardReceiptRouter({
    cards: publisher,
    approvals: {
      resolveCardClick: async () => {
        decisions += 1
        return "已从招乎一次性批准，任务将继续执行。"
      }
    },
    userInput: { resolveCardAnswers: async () => "unused" },
    events: {
      enqueueProactiveReplies: async () => {
        if (!storageWorks) throw new Error("outbox is unavailable")
        return []
      }
    },
    warn: () => undefined
  })

  const receipt = {
    schemaVersion: 1 as const,
    receiptId: "receipt-storage",
    interactionId: interaction.interactionId,
    kind: "approval" as const,
    tag: `${interaction.tag}:approve`,
    principalId: ROUTE.principalId,
    conversationKey: ROUTE.conversationKey,
    feedback: [],
    occurredAt: new Date().toISOString()
  }

  await router.handle(receipt)
  assert.equal(decisions, 1, "the decision is applied")
  assert.deepEqual(gateway.acknowledged, [], "a receipt whose answer was lost is not acknowledged")

  // The gateway redelivers it.
  storageWorks = true
  await router.handle(receipt)
  assert.equal(decisions, 1, "a redelivery must not decide a second time")
  assert.deepEqual(gateway.acknowledged, ["receipt-storage"], "now it is acknowledged")
  console.log("PASS testAReceiptIsNotAcknowledgedUntilItsAnswerIsQueued")
}

async function testDesktopGroupBindingGrantReachesTheWire(): Promise<void> {
  const gateway = new RecordingGateway()
  const publisher = new ImCardPublisher({
    gateway:gateway as never,interactions:new ImCardInteractionStore(),
    isThreadLive:()=>true,warn:()=>undefined
  })
  await publisher.publish({...approvalCardInput(),botBindingRef:"binding:group:2"})
  assert.equal(gateway.sent[0].botBindingRef,"binding:group:2")
  assert.equal(gateway.sent[0].botEventId,undefined)
  assertRemoteImCardSendV1(gateway.sent[0])
  assert.throws(()=>assertRemoteImCardSendV1({...gateway.sent[0],botEventId:"another-event"}))
  assert.throws(()=>assertRemoteImCardSendV1({...gateway.sent[0],botBindingRef:"missing"}))
  console.log("PASS testDesktopGroupBindingGrantReachesTheWire")
}

async function main(): Promise<void> {
  await testDesktopGroupBindingGrantReachesTheWire()
  testEveryBuiltCardSatisfiesTheContract()
  testEveryKvRowIsShapedTheWayTheClientParses()
  testEveryPendingCardPointsAtTextModeAboveItsBody()
  testTheTargetListOffersExactlyThePrintedNumbers()
  testTheQuestionFormMirrorsTheTextEscapeHatch()
  testARefusedSubmitLeavesTheFormUsable()
  await testProjectDecisionReceiptsUseTheirExistingAdapters()
  await testTheCardCarriesTheSameGateAsTheShortCode()
  await testASecondClickFindsTheCodeAlreadySpent()
  await testAClickFromAnotherPrincipalIsRefused()
  await testAClickOnAForgottenCardIsExplainedNotSwallowed()
  await testAnUnsendableCardLeavesTheShortCodeWorking()
  testAnUnresolvedReceiptIsAValidPayload()
  await testAForgottenCardIsActuallyClosed()
  await testAnUpdateDuringTheSendStillLands()
  testAnUnknownKindNeverCostsTheClick()
  await testAStaleCloseCannotOverwriteADecision()
  await testAnUnconfirmedClosureIsRetried()
  await testAReceiptIsNotAcknowledgedUntilItsAnswerIsQueued()
  await testTextModeSendsNoCard()
  await testAnUnreadableReplyModeStillSendsTheCard()
  await testWithheldNoticesGoOutOnceForTheirOwnConversation()
  await testANoticeWhoseGateClosesMidwayIsWithdrawn()
  await testAFailedResendIsKeptForTheNextTry()
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
