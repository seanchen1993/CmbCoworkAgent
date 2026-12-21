import { createHash, randomUUID } from "node:crypto"
import type { AttachmentEndpoint } from "../../shared/attachment-delivery"
import {
  ESTIMATED_TOKENS_PER_CHAT_IMAGE,
  resolveImageInputLimits
} from "../../shared/chat-image-budget"
import {
  assertIdleModelServiceHours,
  IdleModelServiceHoursError
} from "../../shared/idle-model-service-window"
import { declaredImageCapability, isModelAvailable } from "../../shared/model-catalog"
import { calculateModelInputBudgetTokens } from "../../shared/model-token-budget"
import {
  AttachmentReadRound,
  FigureBudgetError,
  type GrantedDocument
} from "../attachment-reader/round"
import { readWithModel, type ReaderReceipt } from "../attachment-reader/transport"
import { attachmentRouteFingerprint } from "../models/attachment-route"
import { attachmentConnectionIdentity, getModelConnection } from "../models/connection"
import { getModelConfigByRef } from "../models/registry"
import { getUserInfo } from "../storage"

export interface ReaderModel {
  fingerprint: string
  label: string
  origin: string
  vision: boolean
  endpoint: AttachmentEndpoint
}

const unavailable = "模型路线或身份不可用，请检查配置并选择兼容 Chat Completions 工具的模型"

function resolveRoute(endpoint: AttachmentEndpoint) {
  const config = getModelConfigByRef(endpoint.modelId)
  assertIdleModelServiceHours(config)
  if (
    !isModelAvailable(config) ||
    config.ref !== endpoint.modelId ||
    declaredImageCapability(config) !== endpoint.capability ||
    !config.apiKey?.trim() ||
    !config.model.trim() ||
    !config.maxTokens ||
    !config.maxOutputTokens ||
    (config.transport !== undefined &&
      (config.transport !== "idle-gateway" || !["pro", "ultra"].includes(config.model))) ||
    attachmentConnectionIdentity(config) === "" ||
    attachmentRouteFingerprint(config) !== endpoint.routeFingerprint
  )
    throw new Error(unavailable)

  const url = new URL(config.baseUrl)
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /\/(?:responses|messages|chat\/completions)\/?$/i.test(url.pathname)
  )
    throw new Error(unavailable)
  url.pathname = url.pathname.replace(/\/$/, "") + "/chat/completions"

  const inputBudget = calculateModelInputBudgetTokens(config.maxTokens, config.maxOutputTokens)
  const imageLimits = resolveImageInputLimits(config.imageInputLimits)
  imageLimits.estimatedTokensPerImage = Math.max(
    ESTIMATED_TOKENS_PER_CHAT_IMAGE,
    imageLimits.estimatedTokensPerImage
  )
  const user = getUserInfo()
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        "desktop-reader-v1",
        endpoint.routeFingerprint,
        endpoint.capability,
        config.name,
        config.idleModelEnvironment,
        config.maxTokens,
        config.maxOutputTokens,
        config.imageInputLimits,
        user?.sapId,
        user?.ystId
      ])
    )
    .digest("hex")
  return {
    config,
    model: {
      fingerprint,
      endpoint: { ...endpoint },
      label: config.name,
      origin: url.origin,
      vision: endpoint.capability === "vision"
    },
    route: {
      account: fingerprint,
      key: config.apiKey,
      url: url.href,
      model: config.model,
      visionToolResults: endpoint.capability === "vision",
      inputBudget,
      imageLimits
    },
    maxOutputTokens: config.maxOutputTokens
  }
}

export function resolveReaderModel(endpoint: AttachmentEndpoint): ReaderModel {
  try {
    return resolveRoute(endpoint).model
  } catch (error) {
    if (error instanceof IdleModelServiceHoursError) throw error
    throw new Error(unavailable)
  }
}

function recentTurns(history: { question: string; answer: string }[]) {
  let remaining = 16384
  const turns: typeof history = []
  for (const { question, answer } of history.slice(-4).reverse()) {
    remaining -= question.length + answer.length
    if (remaining < 0) break
    turns.unshift({ question, answer })
  }
  return turns
}

export async function askDesktopModel(options: {
  model: ReaderModel
  documents: readonly GrantedDocument[]
  question: string
  history: { question: string; answer: string }[]
  images: boolean
  assertCurrent: () => void
  signal: AbortSignal
  record: (receipt: ReaderReceipt) => void
}): Promise<string> {
  const { model, documents, images, signal, assertCurrent } = options
  try {
    signal.throwIfAborted()
    assertCurrent()
    const { config, route, maxOutputTokens } = resolveRoute(model.endpoint)
    if (route.account !== model.fingerprint || (images && !route.visionToolResults))
      throw new Error(unavailable)

    // One fresh gateway session per question, with no ordinary thread or cache identifier.
    const sessionId = randomUUID()
    const send = async (url: URL, init: RequestInit) => {
      const connection = getModelConnection(config, {
        sessionId,
        fetch: async (input, final) => {
          const headers = new Headers(final?.headers)
          const gateway = config.transport === "idle-gateway"
          if (
            String(input) !== route.url ||
            final?.body !== init.body ||
            final?.redirect !== "manual" ||
            attachmentRouteFingerprint(config, headers) !== model.endpoint.routeFingerprint ||
            (attachmentConnectionIdentity(config, headers) !== undefined &&
              headers.get("x-session-id") !== sessionId) ||
            (gateway
              ? headers.get("x-gateway-key") !== route.key || headers.has("authorization")
              : headers.get("authorization") !== "Bearer " + route.key)
          )
            throw new Error(unavailable)
          assertCurrent()
          if (resolveReaderModel(model.endpoint).fingerprint !== model.fingerprint)
            throw new Error(unavailable)
          signal.throwIfAborted()
          const response = await fetch(input, final)
          // The shared gateway adapter otherwise clones and parses unbounded error bodies.
          if (gateway && !response.ok) {
            void response.body?.cancel().catch(() => {})
            return new Response(null, { status: response.status })
          }
          return response
        }
      })
      return connection.fetch!(url, init)
    }
    const round = new AttachmentReadRound(documents, {
      desktop: true,
      text: true,
      image: images,
      visionToolResults: route.visionToolResults,
      requireSelectedFigures: images,
      limits: route.imageLimits,
      remainingTokens: route.inputBudget,
      signal,
      // Long scans yield and check the lightweight document leases every 128 passages.
      assertCurrent: () => signal.throwIfAborted()
    })
    const answer = await readWithModel({
      round,
      signal,
      question: options.question,
      revisions: documents.map((doc) => doc.revision),
      record: options.record,
      route: () => {
        assertCurrent()
        return route
      },
      desktop: { history: recentTurns(options.history), maxOutputTokens, send }
    })
    if (answer.length <= 16384) return answer
    const notice = "\n（回答过长，已截断）"
    return answer.slice(0, 16384 - notice.length).replace(/[\uD800-\uDBFF]$/, "") + notice
  } catch (error) {
    if (signal.aborted) throw new Error("已停止附件问答")
    if (error instanceof IdleModelServiceHoursError) throw error
    if (error instanceof FigureBudgetError)
      throw new Error("图片超出模型额度，请改用文字或选择其他模型")
    throw new Error("附件问答失败，请检查授权、额度和模型工具支持，或选择直接发送")
  }
}
