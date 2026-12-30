import { AsyncLocalStorage } from "node:async_hooks"
import { ChatOpenAICompletions, ChatOpenAIResponses, type OpenAIClient } from "@langchain/openai"

/** One SDK request owns one HTTP watchdog, including concurrent runs of the same model. */
interface StreamActivity {
  observe?: (event: unknown) => void
}
export const modelStreamActivity = new AsyncLocalStorage<StreamActivity>()

// Inspect the already parsed SDK events. Keeping another copy of a large tool call
// in the bounded wire diagnostics would defeat its memory limit.
async function trackOutput<T>(open: () => Promise<AsyncIterable<T>>): Promise<AsyncIterable<T>> {
  const activity: StreamActivity = {}
  const source = await modelStreamActivity.run(activity, open)
  if (!activity.observe) return source
  return {
    // The repetition guard aborts the SDK controller if it discards a response.
    ...("controller" in source ? { controller: source.controller } : {}),
    async *[Symbol.asyncIterator]() {
      for await (const event of source) {
        activity.observe?.(event)
        yield event
      }
    }
  }
}

export class TrackedChatCompletions extends ChatOpenAICompletions {
  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParamsStreaming, options?: OpenAIClient.RequestOptions
  ): Promise<AsyncIterable<OpenAIClient.Chat.Completions.ChatCompletionChunk>>
  override completionWithRetry(
    request: OpenAIClient.Chat.ChatCompletionCreateParamsNonStreaming, options?: OpenAIClient.RequestOptions
  ): Promise<OpenAIClient.Chat.ChatCompletion>
  override completionWithRetry(request: OpenAIClient.Chat.ChatCompletionCreateParams, options?: OpenAIClient.RequestOptions) {
    return request.stream ? trackOutput(() => super.completionWithRetry(request, options))
      : super.completionWithRetry(request, options)
  }
}

export class TrackedChatResponses extends ChatOpenAIResponses {
  override completionWithRetry(
    request: OpenAIClient.Responses.ResponseCreateParamsStreaming, options?: OpenAIClient.RequestOptions
  ): Promise<AsyncIterable<OpenAIClient.Responses.ResponseStreamEvent>>
  override completionWithRetry(
    request: OpenAIClient.Responses.ResponseCreateParamsNonStreaming, options?: OpenAIClient.RequestOptions
  ): Promise<OpenAIClient.Responses.Response>
  override completionWithRetry(request: OpenAIClient.Responses.ResponseCreateParams, options?: OpenAIClient.RequestOptions) {
    return request.stream ? trackOutput(() => super.completionWithRetry(request, options))
      : super.completionWithRetry(request, options)
  }
}
