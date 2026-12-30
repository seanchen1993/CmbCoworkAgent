import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager"
import type { BaseMessage } from "@langchain/core/messages"
import type { ChatGenerationChunk, ChatResult } from "@langchain/core/outputs"
import { TrackedChatCompletions } from "./model-stream-activity"
import { repetitionStream } from "./model-repetition-stream"
import {
  ChatOpenAICompletions,
  convertMessagesToCompletionsMessageParams,
  type OpenAIClient
} from "@langchain/openai"

const THINK_OPEN_TAG = "<think>"
const THINK_CLOSE_TAG = "</think>"

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function extractReasoningText(reasoning: unknown): string {
  if (typeof reasoning === "string") return reasoning
  if (Array.isArray(reasoning)) {
    return reasoning.map(extractReasoningText).filter(Boolean).join("")
  }
  if (reasoning && typeof reasoning === "object") {
    const record = reasoning as Record<string, unknown>
    if (typeof record.text === "string") return record.text
    if (typeof record.reasoning === "string") return record.reasoning
    if (typeof record.reasoning_content === "string") return record.reasoning_content
    if (typeof record.reasoning_text === "string") return record.reasoning_text
    if (typeof record.content === "string") return record.content
    if (typeof record.summary === "string") return record.summary
    if (typeof record.delta === "string") return record.delta
    if (Array.isArray(record.parts))
      return record.parts.map(extractReasoningText).filter(Boolean).join("")
    if (Array.isArray(record.reasoning_details)) {
      return record.reasoning_details.map(extractReasoningText).filter(Boolean).join("")
    }
    if (Array.isArray(record.summary))
      return record.summary.map(extractReasoningText).filter(Boolean).join("")
    if (Array.isArray(record.details))
      return record.details.map(extractReasoningText).filter(Boolean).join("")
  }
  return ""
}

export function extractReasoningFromRecord(record: Record<string, unknown>): string {
  const additionalKwargs = asRecord(record.additional_kwargs)
  return extractReasoningText(
    record.reasoning ??
      record.reasoning_content ??
      record.reasoning_text ??
      record.reasoning_details ??
      record.summary ??
      record.details ??
      record.delta ??
      additionalKwargs?.reasoning ??
      additionalKwargs?.reasoning_content ??
      additionalKwargs?.reasoning_text ??
      additionalKwargs?.reasoning_details ??
      additionalKwargs?.summary ??
      additionalKwargs?.details ??
      additionalKwargs?.delta
  )
}

function attachReasoningToAdditionalKwargs<T>(message: T, reasoning: string): T {
  if (!reasoning) return message
  const reasoningText = reasoning

  const writableMessage = message as {
    additional_kwargs?: Record<string, unknown>
    lc_kwargs?: { additional_kwargs?: Record<string, unknown> }
  }
  const additionalKwargs = asRecord(writableMessage.additional_kwargs) ?? {}
  writableMessage.additional_kwargs = {
    ...additionalKwargs,
    reasoning: reasoningText
  }

  if (writableMessage.lc_kwargs) {
    const lcAdditionalKwargs = asRecord(writableMessage.lc_kwargs.additional_kwargs) ?? {}
    writableMessage.lc_kwargs = {
      ...writableMessage.lc_kwargs,
      additional_kwargs: {
        ...lcAdditionalKwargs,
        reasoning: reasoningText
      }
    }
  }

  return message
}

function hasThinkOpenTag(text: string): boolean {
  return text.includes(THINK_OPEN_TAG)
}

function hasThinkCloseTag(text: string): boolean {
  return text.includes(THINK_CLOSE_TAG)
}

function startsWithThinkTag(text: string): boolean {
  return text.trimStart().startsWith(THINK_OPEN_TAG)
}

function resolveThinkOpenState(initialState: boolean, text: string): boolean {
  let thinkingOpen = initialState
  const tagPattern = /<\/?think>/g
  let match: RegExpExecArray | null = null

  while ((match = tagPattern.exec(text)) !== null) {
    thinkingOpen = match[0] === THINK_OPEN_TAG
  }

  return thinkingOpen
}

function normalizeReasoningBlock(reasoning: unknown): string {
  const reasoningText = extractReasoningText(reasoning).trim()
  if (!reasoningText) return ""

  if (hasThinkOpenTag(reasoningText)) {
    return resolveThinkOpenState(false, reasoningText)
      ? `${reasoningText}${THINK_CLOSE_TAG}\n\n`
      : reasoningText
  }

  return `${THINK_OPEN_TAG}${reasoningText}${THINK_CLOSE_TAG}\n\n`
}

function mergeReasoningIntoContent(content: unknown, reasoning: unknown): string {
  const contentText = typeof content === "string" ? content : ""
  const reasoningBlock = normalizeReasoningBlock(reasoning)
  if (!reasoningBlock) return contentText
  if (startsWithThinkTag(contentText)) return contentText

  return contentText ? `${reasoningBlock}\n${contentText}` : reasoningBlock
}

export class ToolCallAwareChatOpenAICompletions extends TrackedChatCompletions {
  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParamsStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ): Promise<AsyncIterable<OpenAIClient.Chat.Completions.ChatCompletionChunk>>
  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ): Promise<OpenAIClient.Chat.ChatCompletion>
  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParams,
    requestOptions?: OpenAIClient.RequestOptions
  ) {
    if (!request.stream) return super.completionWithRetry(request, requestOptions)
    const stream = super.completionWithRetry(request, requestOptions)
    const attempt = repetitionStream.getStore()
    return attempt
      ? stream.then((source) => attempt.monitor(source, extractReasoningFromRecord))
      : stream
  }

  override _streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const stream = super._streamResponseChunks(messages, options, runManager)
    const attempt = repetitionStream.getStore()
    const chunks = attempt?.options.chunks
    if (!attempt || !chunks) return stream
    // LangGraph forwards this same object in messages mode, including usage
    // chunks. A provider id can repeat across attempts and is not a safe key.
    return (async function* () {
      for await (const chunk of stream) {
        chunks.set(chunk.message, attempt.draft)
        yield chunk
      }
    })()
  }

  override _convertCompletionsDeltaToBaseMessageChunk(
    ...args: Parameters<ChatOpenAICompletions["_convertCompletionsDeltaToBaseMessageChunk"]>
  ): ReturnType<ChatOpenAICompletions["_convertCompletionsDeltaToBaseMessageChunk"]> {
    const [delta, rawResponse, defaultRole] = args
    // Some OpenAI-compatible providers omit role for the entire completion stream.
    // A generic leading text or empty chunk also loses later tools during concat,
    // so every role-less chunk must use the assistant completion default.
    // The upstream converter still prefers delta.role over this fallback.
    return super._convertCompletionsDeltaToBaseMessageChunk(
      delta,
      rawResponse,
      defaultRole ?? "assistant"
    )
  }
}

export class InterleavedThinkingChatOpenAICompletions extends ToolCallAwareChatOpenAICompletions {
  private thinkingOpen = false
  private readonly exposeReasoning: boolean
  private readonly requestFields: unknown

  constructor(fields?: unknown, options?: { exposeReasoning?: boolean }) {
    super(fields as never)
    this.requestFields = fields
    this.exposeReasoning = options?.exposeReasoning === true
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const requestCompletions = new InterleavedThinkingChatOpenAICompletions(this.requestFields, {
      exposeReasoning: this.exposeReasoning
    })
    yield* requestCompletions.streamResponseChunksWithRequestState(messages, options, runManager)
  }

  private async *streamResponseChunksWithRequestState(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    this.thinkingOpen = false
    try {
      yield* super._streamResponseChunks(messages, options, runManager)
    } finally {
      this.thinkingOpen = false
    }
  }

  // Some OpenAI-compatible providers return reasoning outside content.
  // Convert it to the <think> format that the rest of the agent pipeline
  // already preserves across tool-call turns.
  override _convertCompletionsMessageToBaseMessage(
    ...args: Parameters<ChatOpenAICompletions["_convertCompletionsMessageToBaseMessage"]>
  ): ReturnType<ChatOpenAICompletions["_convertCompletionsMessageToBaseMessage"]> {
    try {
      const [message, rawResponse] = args
      const reasoning = extractReasoningFromRecord(message as unknown as Record<string, unknown>)
      const normalizedMessage = {
        ...message,
        content: mergeReasoningIntoContent(message.content, reasoning)
      }
      const baseMessage = super._convertCompletionsMessageToBaseMessage(
        normalizedMessage,
        rawResponse
      )
      return this.exposeReasoning
        ? attachReasoningToAdditionalKwargs(baseMessage, reasoning)
        : baseMessage
    } catch (e) {
      console.warn(
        "[InterleavedThinking] _convertCompletionsMessageToBaseMessage failed, falling back to base:",
        e
      )
      return super._convertCompletionsMessageToBaseMessage(...args)
    }
  }

  override _convertCompletionsDeltaToBaseMessageChunk(
    ...args: Parameters<ChatOpenAICompletions["_convertCompletionsDeltaToBaseMessageChunk"]>
  ): ReturnType<ChatOpenAICompletions["_convertCompletionsDeltaToBaseMessageChunk"]> {
    try {
      const [delta, rawResponse, defaultRole] = args
      const reasoningText = extractReasoningFromRecord(delta as unknown as Record<string, unknown>)
      const contentText = typeof delta.content === "string" ? delta.content : ""
      const hasToolCalls = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0
      const shouldCloseThink =
        this.thinkingOpen &&
        (!reasoningText || reasoningText.length === 0) &&
        (contentText.length > 0 || hasToolCalls || rawResponse.choices?.[0]?.finish_reason != null)

      let nextContent = contentText
      if (reasoningText) {
        let reasoningChunk = reasoningText
        if (this.thinkingOpen && startsWithThinkTag(reasoningChunk)) {
          reasoningChunk = reasoningChunk.replace(/^\s*<think>/, "")
        }
        if (
          !this.thinkingOpen &&
          !hasThinkOpenTag(reasoningChunk) &&
          !hasThinkCloseTag(reasoningChunk)
        ) {
          reasoningChunk = `${THINK_OPEN_TAG}${reasoningChunk}`
        }

        const thinkingOpenAfterReasoning = resolveThinkOpenState(this.thinkingOpen, reasoningChunk)
        nextContent = reasoningChunk

        if (
          thinkingOpenAfterReasoning &&
          (contentText.length > 0 ||
            hasToolCalls ||
            rawResponse.choices?.[0]?.finish_reason != null)
        ) {
          nextContent += `${THINK_CLOSE_TAG}${contentText.length > 0 ? `\n\n${contentText}` : ""}`
          this.thinkingOpen = false
        } else {
          if (contentText.length > 0) {
            nextContent += reasoningChunk.length > 0 ? `\n${contentText}` : contentText
          }
          this.thinkingOpen = thinkingOpenAfterReasoning
        }
      } else if (shouldCloseThink) {
        nextContent =
          nextContent.length > 0 ? `${THINK_CLOSE_TAG}\n\n${nextContent}` : THINK_CLOSE_TAG
        this.thinkingOpen = false
      }

      const chunk = super._convertCompletionsDeltaToBaseMessageChunk(
        {
          ...delta,
          content: nextContent
        },
        rawResponse,
        defaultRole ?? (reasoningText ? "assistant" : undefined)
      )
      return this.exposeReasoning ? attachReasoningToAdditionalKwargs(chunk, reasoningText) : chunk
    } catch (e) {
      console.warn(
        "[InterleavedThinking] _convertCompletionsDeltaToBaseMessageChunk failed, falling back to base:",
        e
      )
      this.thinkingOpen = false
      return super._convertCompletionsDeltaToBaseMessageChunk(...args)
    }
  }
}

export class ReasoningDisplayChatOpenAICompletions extends ToolCallAwareChatOpenAICompletions {
  override _convertCompletionsMessageToBaseMessage(
    ...args: Parameters<ChatOpenAICompletions["_convertCompletionsMessageToBaseMessage"]>
  ): ReturnType<ChatOpenAICompletions["_convertCompletionsMessageToBaseMessage"]> {
    try {
      const [message, rawResponse] = args
      const baseMessage = super._convertCompletionsMessageToBaseMessage(message, rawResponse)
      return attachReasoningToAdditionalKwargs(
        baseMessage,
        extractReasoningFromRecord(message as unknown as Record<string, unknown>)
      )
    } catch (e) {
      console.warn(
        "[ReasoningDisplay] _convertCompletionsMessageToBaseMessage failed, falling back to base:",
        e
      )
      return super._convertCompletionsMessageToBaseMessage(...args)
    }
  }

  override _convertCompletionsDeltaToBaseMessageChunk(
    ...args: Parameters<ChatOpenAICompletions["_convertCompletionsDeltaToBaseMessageChunk"]>
  ): ReturnType<ChatOpenAICompletions["_convertCompletionsDeltaToBaseMessageChunk"]> {
    try {
      const [delta, rawResponse, defaultRole] = args
      const reasoning = extractReasoningFromRecord(delta as unknown as Record<string, unknown>)
      const chunk = super._convertCompletionsDeltaToBaseMessageChunk(
        delta,
        rawResponse,
        defaultRole ?? (reasoning ? "assistant" : undefined)
      )
      return attachReasoningToAdditionalKwargs(chunk, reasoning)
    } catch (e) {
      console.warn(
        "[ReasoningDisplay] _convertCompletionsDeltaToBaseMessageChunk failed, falling back to base:",
        e
      )
      return super._convertCompletionsDeltaToBaseMessageChunk(...args)
    }
  }
}

const DEEPSEEK_MESSAGES = Symbol("deepseekMessages")
type DeepSeekRequestOptions = OpenAIClient.RequestOptions & {
  [DEEPSEEK_MESSAGES]?: OpenAIClient.Chat.ChatCompletionMessageParam[]
}

/** Keep reasoning in durable message metadata, and replay it as a sibling of content. */
export class DeepSeekChatOpenAICompletions extends ReasoningDisplayChatOpenAICompletions {
  private reasoningMessages(messages: BaseMessage[]) {
    return messages.flatMap((message) =>
      convertMessagesToCompletionsMessageParams({ messages: [message], model: this.model }).map(
        (param) =>
          param.role === "assistant"
            ? {
                ...param,
                reasoning_content: extractReasoningFromRecord(
                  message as unknown as Record<string, unknown>
                )
              }
            : param
      )
    )
  }

  override _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): Promise<ChatResult> {
    // Non-streaming LangChain forwards options.options to completionWithRetry.
    // Streaming invoke delegates to our _streamResponseChunks instead.
    return super._generate(
      messages,
      this.invocationParams(options).stream
        ? options
        : {
            ...options,
            options: {
              ...options.options,
              [DEEPSEEK_MESSAGES]: this.reasoningMessages(messages)
            }
          },
      runManager
    )
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    yield* super._streamResponseChunks(
      messages,
      // Streaming LangChain forwards the call options directly. Keep this
      // metadata call-local so concurrent requests never share message state.
      { ...options, [DEEPSEEK_MESSAGES]: this.reasoningMessages(messages) },
      runManager
    )
  }

  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParamsStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ): Promise<AsyncIterable<OpenAIClient.Chat.Completions.ChatCompletionChunk>>
  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming,
    requestOptions?: OpenAIClient.RequestOptions
  ): Promise<OpenAIClient.Chat.Completions.ChatCompletion>
  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParams,
    requestOptions?: DeepSeekRequestOptions
  ) {
    const { [DEEPSEEK_MESSAGES]: messages, ...httpOptions } = requestOptions ?? {}
    const body = messages ? { ...request, messages } : request
    return body.stream
      ? super.completionWithRetry(body, httpOptions)
      : super.completionWithRetry(
          body as OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming,
          httpOptions
        )
  }
}
