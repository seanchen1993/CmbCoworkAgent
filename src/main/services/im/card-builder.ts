import type { ImCardInteractionKind } from "../../../shared/im-gateway-contract"

/**
 * Builds Zhaohu custom-card component arrays.
 *
 * Everything here is pure: it turns an approval or a question set into the
 * platform's component JSON and nothing else. The gateway forwards the array
 * verbatim, so a new component shape never needs a gateway release — and a
 * mistake here can only produce a card that fails to render, never a decision
 * that bypasses a gate.
 *
 * Card text is deliberately duplicated from the text notification rather than
 * replacing it. The card can fail to send (platform error, an old client that
 * does not know a component); the text and its short code must still stand on
 * their own, because an approval waits forever and has no other way out.
 */

/** 状态组件 style: 1-blue 2-red 3-green 4-orange 5-black */
const STATUS_STYLE = { blue: 1, red: 2, green: 3, orange: 4, black: 5 } as const

/** 按钮 action: 1-跳转 2-回传 3-卡片交互 */
const BUTTON_ACTION_FEEDBACK = 2

/** exclusionOperate style: 1-有帮助无帮助 2-接受拒绝 */
const EXCLUSION_STYLE_ACCEPT_REJECT = 2

/** CommonOperate status: 0-普通 1-选中 2-不可点击 */
const BUTTON_STATUS_NORMAL = 0
const BUTTON_STATUS_SELECTED = 1
const BUTTON_STATUS_DISABLED = 2

export type CardComponent = Record<string, unknown>

/**
 * 卡片交互链接规则:
 * zhclient:///?actionCode=XXX&actionParams=UrlEncode(Base64(params))
 * actionCode 9 是「发送回执」，也是 interactive 提交按钮唯一支持的取值。
 */
export function cardReceiptActionLink(tag: string): { url: string } {
  const params = Buffer.from(JSON.stringify({ tag }), "utf8").toString("base64")
  return { url: `zhclient:///?actionCode=9&actionParams=${encodeURIComponent(params)}` }
}

function titleComponent(content: string): CardComponent {
  return { type: "title", content }
}

function statusComponent(content: string, style: number): CardComponent {
  return { type: "status", content, style }
}

/** 内容组件的每行最多 100 行，超出由客户端截断。 */
function contentComponent(lines: ReadonlyArray<string>, model = 0): CardComponent {
  return {
    type: "content",
    model,
    list: lines.map((line) => ({ content: line }))
  }
}

/**
 * InnerKV.title 最多显示 9 个字符，超出客户端截断。
 *
 * `value` is a list of InnerContent objects, never a list of bare strings. The
 * field is typed only as `List` in the spec, so the shape has to be read off
 * the worked example — and getting it wrong is not a degraded row, it is a
 * blank card: the client abandons the whole component array and renders an
 * empty bubble, while the send API still answers code=0 with a message id.
 * Every card here carries a kv, so that silently cost us all five of them.
 */
function kvComponent(pairs: ReadonlyArray<{ title: string; value: string }>): CardComponent {
  return {
    type: "kv",
    list: pairs.map((pair) => ({
      title: kvTitle(pair.title),
      value: [{ content: pair.value }]
    }))
  }
}

/**
 * The client renders key and value flush against each other, so the separator
 * has to live in the key — 「已答题要」 is what a bare key looks like. The spec's
 * own example writes `"title": "时间："`, colon included, which is the same
 * convention arrived at from the other direction.
 *
 * Applied here rather than at the four call sites so a new row cannot forget
 * it. Headers reach this from model output, so a key that already ends in a
 * colon keeps the one it has instead of collecting a second.
 */
function kvTitle(title: string): string {
  return /[：:]$/u.test(title) ? title : `${title}：`
}

/**
 * The kv key naming where a card came from.
 *
 * Not 「会话」: the value is a reply prefix, and those name their own kind —
 * 「会话：重构登录」, 「收件箱」, 「特性：xxx」. Pairing them with 「会话」 read as
 * 「会话 会话：重构登录」 for threads and was simply wrong for the other two.
 * 「来源」 is the one key that stays true for every prefix shape.
 */
const KV_SOURCE_TITLE = "来源"

/**
 * Where a live card sends a reader who cannot see all of it.
 *
 * The client shortens cards by its own rules — a content component past 100
 * lines, a kv key past 9 characters, and whatever else it does not document —
 * and tells nobody, so only the reader can know. /文字模式 answers the very
 * card the line sits on: switching re-sends every pending notice as text.
 *
 * Under the header and above the body: the body is what runs long, and
 * however the client shortens an overlong card, the top is what stays in view.
 * Terminal cards go without — nothing on them is waiting to be re-sent.
 */
export const IM_CARD_TEXT_MODE_HINT = "显示不全？发送 /文字模式 改为文字"

function textModeHintComponent(group = false): CardComponent {
  return contentComponent(
    [group ? "显示不全？在本群 @机器人 发送 /文字模式 开" : IM_CARD_TEXT_MODE_HINT],
    1
  )
}

export interface ApprovalCardInput {
  group?: boolean
  /** Where this gate came from — the reader must never have to guess. */
  targetLabel: string
  operation: string
  detail: string
  tag: string
  allowedDecisions: ReadonlyArray<"approve" | "reject">
}

/**
 * The card carries the same information as the text notice, including which
 * session is asking. A card fired by a scheduler reminder can reach someone
 * bound to a different session entirely, and approving a file write without
 * knowing which task asked is exactly the failure the text prefix prevents.
 */
export function buildApprovalCard(input: ApprovalCardInput): CardComponent[] {
  const lines = input.detail.split("\n")
  const details: CardComponent[] = []
  for (let start = 0; start < lines.length; start += 100) {
    details.push(contentComponent(lines.slice(start, start + 100)))
  }
  const buttons: CardComponent[] = []
  if (input.allowedDecisions.includes("approve")) {
    buttons.push({
      content: "一次性批准",
      action: BUTTON_ACTION_FEEDBACK,
      tag: `${input.tag}:approve`,
      style: 1,
      status: BUTTON_STATUS_NORMAL,
      disable: 0
    })
  }
  if (input.allowedDecisions.includes("reject")) {
    buttons.push({
      content: "拒绝",
      action: BUTTON_ACTION_FEEDBACK,
      tag: `${input.tag}:reject`,
      style: 2,
      status: BUTTON_STATUS_NORMAL,
      disable: 0
    })
  }

  const components: CardComponent[] = [
    titleComponent("需要批准"),
    statusComponent("待处理", STATUS_STYLE.orange),
    kvComponent([
      { title: KV_SOURCE_TITLE, value: input.targetLabel },
      { title: "操作", value: input.operation }
    ]),
    textModeHintComponent(input.group),
    ...(input.group ? [contentComponent(["仅绑定 Bot 的本人可批准或拒绝本次操作。"], 1)] : []),
    ...details
  ]
  if (buttons.length > 0) {
    components.push({
      type: "exclusionOperate",
      style: EXCLUSION_STYLE_ACCEPT_REJECT,
      list: buttons
    })
  }
  return components
}

export interface ResolvedCardInput {
  targetLabel: string
  operation: string
  /** 已批准 / 已拒绝 / 已在桌面处理 / 已取消 */
  outcome: string
  outcomeStyle: "approved" | "rejected" | "neutral"
  detail?: string
}

/**
 * The terminal card that replaces a live one.
 *
 * update-custom-card accepts only the static component set — `interactive` is
 * not in its whitelist — so a resolved form cannot keep its inputs. Rebuilding
 * as a static card is the only supported path, not a workaround.
 */
export function buildResolvedCard(input: ResolvedCardInput): CardComponent[] {
  const style =
    input.outcomeStyle === "approved"
      ? STATUS_STYLE.green
      : input.outcomeStyle === "rejected"
        ? STATUS_STYLE.red
        : STATUS_STYLE.black
  const components: CardComponent[] = [
    titleComponent("需要批准"),
    statusComponent(input.outcome, style),
    kvComponent([
      { title: KV_SOURCE_TITLE, value: input.targetLabel },
      { title: "操作", value: input.operation }
    ])
  ]
  if (input.detail) {
    components.push(contentComponent(input.detail.split("\n").filter((line) => line.length > 0)))
  }
  return components
}

export interface QuestionCardQuestion {
  /** Stable within one card; becomes the control's feedbackKey. */
  key: string
  header: string
  question: string
  options: ReadonlyArray<{ label: string; description?: string }>
  allowMultiple?: boolean
  /** True once answered by short code — rendered read-only, never resubmitted. */
  answered?: boolean
  answeredLabel?: string
}

export interface QuestionCardInput {
  group?: boolean
  targetLabel: string
  questions: ReadonlyArray<QuestionCardQuestion>
  tag: string
}

/** listSelector selectModel: 1-自定义选项 2-会话人员 3-搜索 */
const LIST_SELECT_CUSTOM_OPTIONS = 1

/**
 * multiSubmit: 0-单次（默认） 1-不限次数。
 *
 * Unlimited on purpose. The desktop refuses a submit for reasons the client
 * cannot see — a question left blank, the request already answered from the
 * desktop, remote answering switched off — and it says so in a message rather
 * than by replacing the card. Under the default the form is spent by that
 * first attempt, so the one reader who most needs it, the one who missed a
 * question, would be left with a dead form and only the short code.
 *
 * Safe once a submit succeeds, too: the session is gone by then, so a second
 * press is told the request is no longer waiting, and the form has already
 * been replaced by its answered card.
 *
 * 备注写的是「PC客户端支持」。A mobile client that ignores this keeps the form
 * single-use, which is what we have today — the short code stays printed under
 * every card either way.
 */
const MULTI_SUBMIT_UNLIMITED = 1

/**
 * The form's component id.
 *
 * `update-custom-card` does not whitelist `interactive`, so partUpdate is the
 * only way a live form can ever be changed in place, and it addresses
 * components by this id. An id cannot be added to a card that was already
 * sent, so it goes on every form now rather than on the first one that needs
 * it. Fixed rather than derived: ids need only be unique within one message,
 * and a question card carries exactly one form.
 */
const FORM_COMPONENT_ID = "interaction-form"

/**
 * The free-text box holds prose, so it opens taller than one line. Both sets
 * are sent because they are exclusive by platform: iOS reads only fixLine,
 * everything else only minLine/maxLine. Range is 1-10.
 */
const OTHER_INPUT_MIN_LINE = 2
const OTHER_INPUT_MAX_LINE = 6
const OTHER_INPUT_FIX_LINE = 3

/**
 * The free-text control mirrors the text channel's `其他 <回答>` escape: every
 * question there accepts one, so a form without it would be strictly weaker
 * than the short code it is meant to replace.
 */
export const QUESTION_OTHER_SUFFIX = "__other"

function questionTitle(header: string, index: number): string {
  const ordinal = "一二三四五六七八九十"[index] ?? String(index + 1)
  return `问题${ordinal}：${header}`
}

export function buildQuestionCard(input: QuestionCardInput): CardComponent[] {
  // Number before filtering: answering question 1 by text must not renumber
  // question 2 or change the feedback key that identifies its answer.
  const numbered = input.questions.map((question, index) => ({
    question,
    title: questionTitle(question.header, index)
  }))
  const unanswered = numbered.filter(({ question }) => !question.answered)
  const components: CardComponent[] = [
    titleComponent("需要你的选择"),
    statusComponent("待回答", STATUS_STYLE.orange),
    kvComponent([{ title: KV_SOURCE_TITLE, value: input.targetLabel }]),
    textModeHintComponent(input.group)
  ]

  const answered = numbered.filter(({ question }) => question.answered)
  if (answered.length > 0) {
    components.push(
      kvComponent(
        answered.map(({ question, title }) => ({
          title,
          value: question.answeredLabel ?? "已回答"
        }))
      )
    )
  }

  const controls: CardComponent[] = []
  for (const { question, title } of unanswered) {
    // Native form controls have no body-text slot. Keep questions in supported
    // content components, with matching numbered labels on the single form.
    // Do not hide the only copy in promptText, which is replaced on selection.
    components.push(
      { type: "content", model: 0, list: [{ type: [1], content: title }] },
      {
        type: "content",
        model: 0,
        // The client concatenates these rich-text spans. Start each numbered option on a new line.
        list: [
          { content: question.question },
          ...question.options.flatMap((option, index) => [
            { type: [1], content: `\n${index + 1}. ` },
            { content: option.description ? `${option.label}（${option.description}）` : option.label }
          ])
        ]
      }
    )
    // The gateway contract defines string feedback, but not native multi-selector
    // encoding. Use the supported text input with an explicit numbered format.
    controls.push(
      question.allowMultiple
        ? {
            subType: "inputBox",
            title,
            promptText: "填写编号，多个编号用逗号分隔，如 1,2",
            feedbackKey: question.key,
            required: false,
            minLine: 1,
            maxLine: 2,
            fixLine: 1
          }
        : {
            subType: "listSelector",
            title,
            promptText: "请选择",
            feedbackKey: question.key,
            required: false,
            selectModel: LIST_SELECT_CUSTOM_OPTIONS,
            isMultiple: false,
            optionArray: question.options.map((option, index) => ({
              text: `${index + 1}. ${option.label}`,
              value: String(index)
            }))
          }
    )
    // The client caps this box at 1000 characters, where the typed
    // `其他 <回答>` path accepts 4000. An answer longer than the box holds
    // belongs in a message, and the short code under the card still takes it.
    controls.push({
      subType: "inputBox",
      title: `${title} · 其他`,
      promptText: "以上选项都不合适时填写",
      feedbackKey: `${question.key}${QUESTION_OTHER_SUFFIX}`,
      required: false,
      minLine: OTHER_INPUT_MIN_LINE,
      maxLine: OTHER_INPUT_MAX_LINE,
      fixLine: OTHER_INPUT_FIX_LINE
    })
  }

  if (controls.length > 0) {
    components.push({
      type: "interactive",
      id: FORM_COMPONENT_ID,
      inputControlArray: controls,
      submitStatus: 0,
      multiSubmit: MULTI_SUBMIT_UNLIMITED,
      submitButton: {
        submitText: "提交",
        actionLink: cardReceiptActionLink(input.tag)
      }
    })
  }

  return components
}

export interface AnsweredCardInput {
  targetLabel: string
  answers: ReadonlyArray<{ header: string; answer: string }>
  outcome: string
}

export function buildAnsweredCard(input: AnsweredCardInput): CardComponent[] {
  const components: CardComponent[] = [
    titleComponent("需要你的选择"),
    statusComponent(input.outcome, STATUS_STYLE.green),
    kvComponent([{ title: KV_SOURCE_TITLE, value: input.targetLabel }])
  ]
  if (input.answers.length > 0) {
    components.push(
      kvComponent(
        input.answers.map((entry, index) => ({
          title: questionTitle(entry.header, index),
          value: entry.answer
        }))
      )
    )
  }
  return components
}

export interface HarnessDecisionCardContext {
  projectName: string
  featureName: string
  threadTitle: string
}

function harnessDecisionContext(context: HarnessDecisionCardContext): CardComponent {
  return kvComponent([
    { title: "项目", value: context.projectName },
    { title: "特性", value: context.featureName },
    { title: "来源会话", value: context.threadTitle }
  ])
}

export interface HumanGateCardInput extends HarnessDecisionCardContext {
  message: string
  tag: string
  group?: boolean
}

export function buildHumanGateCard(input: HumanGateCardInput): CardComponent[] {
  return [
    titleComponent(input.group ? "项目阶段待确认" : "项目模式需要审批"),
    statusComponent("待处理", STATUS_STYLE.orange),
    harnessDecisionContext(input),
    textModeHintComponent(input.group),
    contentComponent(input.message.split("\n").filter((line) => line.length > 0)),
    {
      type: "exclusionOperate",
      style: EXCLUSION_STYLE_ACCEPT_REJECT,
      list: [
        {
          content: input.group ? "批准推进" : "批准",
          action: BUTTON_ACTION_FEEDBACK,
          tag: `${input.tag}:approve`,
          style: 1,
          status: BUTTON_STATUS_NORMAL,
          disable: 0
        },
        {
          content: input.group ? "拒绝并终止" : "拒绝",
          action: BUTTON_ACTION_FEEDBACK,
          tag: `${input.tag}:reject`,
          style: 2,
          status: BUTTON_STATUS_NORMAL,
          disable: 0
        }
      ]
    }
  ]
}

export const BIZ_RETRY_CHOICE_KEY = "choice"
export const BIZ_RETRY_MESSAGE_KEY = "message"

export interface BizRetryCardInput extends HarnessDecisionCardContext {
  group?: boolean
  reason: string
  stageName: string
  stageStatus: string
  contextUsage: string
  assistantTail: string
  nextActionText: string
  tag: string
}

export function buildBizRetryCard(input: BizRetryCardInput): CardComponent[] {
  return [
    titleComponent("托管运行需要介入"),
    statusComponent("待选择", STATUS_STYLE.orange),
    harnessDecisionContext(input),
    textModeHintComponent(input.group),
    kvComponent([
      { title: "当前阶段", value: input.stageName },
      { title: "阶段状态", value: input.stageStatus },
      { title: "上下文", value: input.contextUsage },
      { title: "触发原因", value: input.reason },
      { title: "模型返回", value: input.assistantTail || "（无可展示内容）" }
    ]),
    contentComponent(input.nextActionText.split("\n")),
    {
      type: "interactive",
      id: FORM_COMPONENT_ID,
      inputControlArray: [
        {
          subType: "listSelector",
          title: "可选操作",
          promptText: "托管运行已被挂起，请选择下一步行为",
          feedbackKey: BIZ_RETRY_CHOICE_KEY,
          required: true,
          selectModel: LIST_SELECT_CUSTOM_OPTIONS,
          isMultiple: false,
          optionArray: [
            { text: "在当前会话继续", value: "continue" },
            { text: "开启新会话", value: "new_thread" },
            { text: "终止运行", value: "stop" }
          ]
        },
        {
          subType: "inputBox",
          title: "继续消息",
          promptText: "选择在当前会话继续时可以输入自定义用户消息",
          feedbackKey: BIZ_RETRY_MESSAGE_KEY,
          required: false,
          minLine: OTHER_INPUT_MIN_LINE,
          maxLine: OTHER_INPUT_MAX_LINE,
          fixLine: OTHER_INPUT_FIX_LINE
        }
      ],
      submitStatus: 0,
      multiSubmit: MULTI_SUBMIT_UNLIMITED,
      submitButton: {
        submitText: "确认操作",
        actionLink: cardReceiptActionLink(input.tag)
      }
    }
  ]
}

export interface HarnessDecisionResolvedCardInput extends HarnessDecisionCardContext {
  kind: "human_gate" | "biz_retry"
  outcome: string
  outcomeStyle: "approved" | "rejected" | "neutral"
  detail?: string
}

export function buildHarnessDecisionResolvedCard(
  input: HarnessDecisionResolvedCardInput
): CardComponent[] {
  const style =
    input.outcomeStyle === "approved"
      ? STATUS_STYLE.green
      : input.outcomeStyle === "rejected"
        ? STATUS_STYLE.red
        : STATUS_STYLE.black
  const components: CardComponent[] = [
    titleComponent(input.kind === "human_gate" ? "项目模式需要审批" : "托管运行需要介入"),
    statusComponent(input.outcome, style),
    harnessDecisionContext(input)
  ]
  if (input.detail) components.push(contentComponent(input.detail.split("\n")))
  return components
}

/** The card title for each kind, so an expired card still names what it was. */
const CARD_TITLE: Record<ImCardInteractionKind, string> = {
  approval: "需要批准",
  user_input: "需要你的选择",
  target_bind: "切换会话",
  human_gate: "项目模式需要审批",
  biz_retry: "托管运行需要介入"
}

/** Marks a card whose request is gone — a click from deep in the history. */
export function buildExpiredCard(
  kind: ImCardInteractionKind,
  targetLabel: string
): CardComponent[] {
  return [
    titleComponent(CARD_TITLE[kind] ?? CARD_TITLE.approval),
    statusComponent("已失效", STATUS_STYLE.black),
    kvComponent([{ title: KV_SOURCE_TITLE, value: targetLabel }]),
    contentComponent(["该请求已经结束，这张卡片不再接受操作。"], 1)
  ]
}

/**
 * 「跟随特性配置」 as an explicit option rather than an empty value.
 *
 * The typed path expresses it by omitting the word, but a form cannot show an
 * absence — and an option whose value is the empty string is the one shape a
 * receipt cannot distinguish from 「nothing selected」. So the default is a real
 * value the resolver maps back to omission.
 */
export const TARGET_BIND_MODE_INHERIT = "inherit"

/** feedbackKey for the two controls on a target-bind card. */
export const TARGET_BIND_TARGET_KEY = "target"
export const TARGET_BIND_MODE_KEY = "mode"

export interface TargetBindCardTarget {
  /** 1-based, and the same number the text list prints. */
  index: number
  label: string
  /** 「普通会话」「项目会话」「特性，可创建新会话」 */
  kindLabel: string
}

export interface TargetBindCardInput {
  /** What the conversation is bound to right now, for the reader's bearings. */
  currentLabel: string
  targets: ReadonlyArray<TargetBindCardTarget>
  /** Offered only when the list contains something that creates a session. */
  modeChoices: ReadonlyArray<{ label: string; value: string }>
  tag: string
}

/**
 * The numbered list from `/会话`, as a form.
 *
 * The option values are the same 1-based indexes the text list prints, so a
 * submit and a typed `/绑定 <编号>` reach the identical selection-context
 * lookup. Nothing here can name a target the list did not already authorize.
 */
export function buildTargetBindCard(input: TargetBindCardInput): CardComponent[] {
  const components: CardComponent[] = [
    titleComponent(CARD_TITLE.target_bind),
    statusComponent("待选择", STATUS_STYLE.orange),
    contentComponent(["显示不全？发送 /文字模式 开，再发送 /会话 查看完整文字列表。"], 1),
    kvComponent([{ title: "当前", value: input.currentLabel }])
  ]

  const controls: CardComponent[] = [
    {
      subType: "listSelector",
      title: "切换到",
      promptText: "选择一个会话或特性",
      feedbackKey: TARGET_BIND_TARGET_KEY,
      required: true,
      selectModel: LIST_SELECT_CUSTOM_OPTIONS,
      isMultiple: false,
      optionArray: input.targets.map((target) => ({
        text: `${target.index}. ${target.label}（${target.kindLabel}）`,
        value: String(target.index)
      }))
    }
  ]

  // Only when something in the list can create a session. On an existing
  // session a mode word is refused by the typed path, and offering a control
  // whose every use is an error is worse than not offering it.
  if (input.modeChoices.length > 0) {
    components.push(
      contentComponent(
        [
          "选择已有会话会直接切换；选择特性会在其下新建会话。",
          "新建会话模式仅在特性下新建时生效，已有会话请忽略；不选则跟随特性配置。",
          "Solo：单代理；Multi：可调用子代理；Team：团队协作；Workflow：工作流。"
        ],
        1
      )
    )
    controls.push({
      subType: "listSelector",
      title: "新建会话模式",
      promptText: "请选择",
      feedbackKey: TARGET_BIND_MODE_KEY,
      required: false,
      selectModel: LIST_SELECT_CUSTOM_OPTIONS,
      isMultiple: false,
      optionArray: input.modeChoices.map((choice) => ({
        text: choice.label,
        value: choice.value
      }))
    })
  }

  components.push({
    type: "interactive",
    id: FORM_COMPONENT_ID,
    inputControlArray: controls,
    submitStatus: 0,
    multiSubmit: MULTI_SUBMIT_UNLIMITED,
    submitButton: {
      submitText: "切换",
      actionLink: cardReceiptActionLink(input.tag)
    }
  })

  return components
}

export interface BoundCardInput {
  /** Where the conversation ended up — the same label the text reply names. */
  targetLabel: string
  outcome: string
  detail?: string
}

/** One action uses a normal button, not the paired accept/reject component. */
export function buildSessionSwitchCard(input: {
  label: string
  code: string
  tag: string
}): CardComponent[] {
  return [
    titleComponent("继续此会话"),
    kvComponent([{ title: "来源会话", value: input.label }]),
    contentComponent(["点击下方按钮后，新消息将发到此会话；其他任务会继续执行。"], 1),
    contentComponent([`也可发送：/切换 @${input.code}`], 1),
    {
      type: "operate",
      arrange: 0,
      list: [
        {
          content: "切换到此会话",
          action: BUTTON_ACTION_FEEDBACK,
          tag: input.tag,
          style: 1,
          disable: 0
        }
      ]
    }
  ]
}

/** The terminal card that replaces a live target list once something bound. */
export function buildBoundCard(input: BoundCardInput): CardComponent[] {
  const components: CardComponent[] = [
    titleComponent(CARD_TITLE.target_bind),
    statusComponent(input.outcome, STATUS_STYLE.green),
    kvComponent([{ title: "当前", value: input.targetLabel }])
  ]
  if (input.detail) {
    components.push(contentComponent([input.detail], 1))
  }
  return components
}

export { BUTTON_STATUS_DISABLED, BUTTON_STATUS_SELECTED }
