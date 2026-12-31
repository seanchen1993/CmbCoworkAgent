import { describe, expect, it } from "vitest"
import { extractErrorDetail } from "../../agent/failover"
import { formatImExecutionFailure } from "./execution-failure-reply"

function gatewayDetail(rawBody: string) {
  return extractErrorDetail(new Error("485 status code (no body)"), { status: 485, rawBody })
}

describe("gateway error messages in failure notices", () => {
  const direct = JSON.stringify({ returnCode: "LAILGW0429", errorMsg: "过多的访问请求" })
  const prefixed = `输入参数异常. ${direct}`
  const wrapped = JSON.stringify({ returnCode: "LAILAS1485", errorMsg: prefixed })

  it.each([direct, prefixed, wrapped])("shows the gateway message once for %s", (body) => {
    const detail = gatewayDetail(body)
    expect(detail).toMatchObject({
      status: 485,
      statusLabel: "请求速率限制",
      reason: "过多的访问请求",
      hint: "请稍后重试",
      rawBody: body
    })
    expect(formatImExecutionFailure(detail)).toBe(
      "本轮处理失败（485 请求速率限制）。\n错误原因：过多的访问请求\n请在 App 查看详情。"
    )
  })

  it("redacts the extracted message and drops payloads, extra fields and later lines", () => {
    const body = JSON.stringify({
      returnCode: "LAILAS1485",
      errorMsg:
        "输入参数异常. " +
        JSON.stringify({
          returnCode: "OTHER485",
          errorMsg: '模型参数无效，api_key=test-only-secret {"request":"private"}\nstack-trace',
          debug: "internal-data"
        })
    })
    const text = formatImExecutionFailure(gatewayDetail(body))
    expect(text).toContain("485 输入参数异常")
    expect(text).toContain("错误原因：模型参数无效")
    expect(text).not.toMatch(/test-only-secret|private|stack-trace|internal-data|OTHER485/)
  })

  it("keeps the normal 485 label for malformed details or a code mentioned only in text", () => {
    const text = formatImExecutionFailure(gatewayDetail('输入参数异常. {"errorMsg":"private"'))
    expect(text).not.toContain("private")
    expect(text).toContain("485 输入参数异常")
    const other = gatewayDetail('{"returnCode":"OTHER","errorMsg":"错误 LAILGW0429"}')
    expect(other.statusLabel).toBe("输入参数异常")
    expect(other.reason).toBe("错误 LAILGW0429")
  })
})
