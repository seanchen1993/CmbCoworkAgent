import { setTimeout as delay } from "node:timers/promises"
import {
  DashboardRequestCancelledError,
  dashboardRequestContext,
  getDashboardRequestSignal,
  isDashboardRequestCancelled
} from "../services/dashboard-request-coordinator"

export function isAwardRequest(): boolean {
  const family = dashboardRequestContext.getStore()?.family
  return (
    family === "dashboard:awardsReport" ||
    family === "dashboard:awardsTeamSkillCoverage" ||
    family === "dashboard:userProfiles:awards-market"
  )
}

const delays = [500, 1500, 3000]
const transientStatus = new Set([408, 429, 502, 503, 504])
function transient(error: unknown): boolean {
  // Worker errors are serialized, then wrapped in an IPC-friendly error.
  let cause = error
  for (let i = 0; cause && typeof cause === "object" && i < 8; i++) {
    const { code, message, cause: nested } = cause as Record<string, unknown>
    const status = String(message).match(/(?:^ES |HTTP )(\d{3})\b/)
    if (status) return transientStatus.has(Number(status[1]))
    if (
      /^(ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_(HEADERS_TIMEOUT|BODY_TIMEOUT|CONNECT_TIMEOUT|SOCKET))$/.test(
        String(code)
      ) ||
      /timed out|timeout|fetch failed/i.test(String(message))
    )
      return true
    cause = nested
  }
  return false
}

/** Only the failed read is retried. Never reuse a partial ES page or replay a write. */
export async function readForAward<T>(read: () => Promise<T>): Promise<T> {
  const signal = getDashboardRequestSignal()
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new DashboardRequestCancelledError()
    try {
      const result = await read()
      if (signal?.aborted) throw new DashboardRequestCancelledError()
      if (result && typeof result === "object" && "timed_out" in result && result.timed_out)
        throw new Error("评奖查询未完整返回，ES 服务端超时", { cause: { code: "ETIMEDOUT" } })
      return result
    } catch (error) {
      if (signal?.aborted) throw new DashboardRequestCancelledError()
      if (isDashboardRequestCancelled(error) || attempt >= delays.length || !transient(error))
        throw error
      console.warn(`[Dashboard] Retrying awards read ${attempt + 1}/${delays.length}`)
      await delay(delays[attempt], undefined, { signal }).catch((reason) => {
        if (signal?.aborted) throw new DashboardRequestCancelledError()
        throw reason
      })
    }
  }
}
