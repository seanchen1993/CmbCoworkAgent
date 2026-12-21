import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { closeSync, fstatSync, openSync, readSync, realpathSync, writeSync } from "node:fs"
import { basename, extname, win32 } from "node:path"
import { z } from "zod"
import { approvalBytes } from "./channel"
import { readFrame, writeFrame } from "./frames"
import {
  commandSchema,
  digestSchema,
  protocolVersion,
  readySchema,
  type ReaderCommand
} from "./protocol"
import { referenceSchema, rangeSchema, scopeSchema } from "./vault"
import type { ReaderTask } from "./journal"

const profile = z.strictObject({
  scope: scopeSchema,
  model: z.string(),
  account: z.string(),
  url: z.string(),
  images: z.boolean(),
  allowImport: z.boolean(),
  allowSend: z.boolean()
})
const catalog = z.array(
  z.object({
    name: z.string(),
    ref: referenceSchema,
    range: rangeSchema,
    expires: z.int(),
    missing: z.array(z.string()).optional()
  })
)
const progress = z.strictObject({
  passages: z.array(z.int()),
  figures: z.array(z.int()),
  excerpts: z.array(z.int()),
  uncertain: z.int()
})
const reviewPosition = z.object({
  kind: z.enum(["text", "figure"]),
  position: z.int().positive(),
  delivery: z.enum(["pending", "partial", "confirmed", "unknown"])
})
const reviewPage = z.object({
  start: z.int().positive(),
  total: z.int().nonnegative(),
  verified: z.int().nonnegative(),
  complete: z.boolean(),
  missing: z.array(z.string()),
  next: reviewPosition.extend({ task: digestSchema, retry: z.boolean() }).optional(),
  results: z
    .array(
      reviewPosition.extend({
        analysis: z.string().optional(),
        evidence: z.string().optional()
      })
    )
    .max(8)
})
const deliveryLabel = {
  pending: "尚未确认投递",
  partial: "仅投递摘录",
  confirmed: "已确认投递",
  unknown: "投递结果待查"
}
function positionLabel({ kind, position }: z.infer<typeof reviewPosition>) {
  return (kind === "text" ? "正文片段 " : "图 ") + position
}

const reply = z.strictObject({
  type: z.literal("reply"),
  ok: z.boolean(),
  code: z.literal("image-limit").optional(),
  data: z.unknown().optional()
})
const invalid = "范围或操作无效，未自动重试"
class ImageLimit extends Error {}

export function connectReader(read: () => unknown, write: (value: unknown) => void) {
  const { binding } = readySchema.parse(read())
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  write({
    type: "hello",
    version: protocolVersion,
    key: publicKey.export({ type: "spki", format: "der" }).toString("base64")
  })
  function receive() {
    const result = reply.parse(read())
    if (result.code === "image-limit") throw new ImageLimit()
    if (!result.ok) throw new Error(invalid)
    return result.data
  }
  const context = profile.parse(receive())
  return {
    context,
    request(input: ReaderCommand, original?: Buffer) {
      const reviewed = commandSchema.parse(input)
      write(reviewed)
      const { nonce, version } = z
        .strictObject({
          nonce: digestSchema,
          version: z.literal(protocolVersion)
        })
        .parse(receive())
      const signature = sign(null, approvalBytes(binding, nonce, reviewed), privateKey)
      write({
        type: "confirm",
        version,
        signature: signature.toString("base64"),
        ...(original ? { original: original.toString("base64") } : {})
      })
      return receive()
    }
  }
}

export function selectPositions(value: string, permitted: number[]) {
  if (!value) return []
  if (value === "*") return [...permitted]
  const positions = new Set<number>()
  const allowed = new Set(permitted)
  for (const part of value.split(",")) {
    if (!/^[1-9]\d{0,5}(-[1-9]\d{0,5})?$/.test(part)) throw new Error(invalid)
    const [start, end = start] = part.split("-").map(Number)
    if (end < start || end - start >= allowed.size) throw new Error(invalid)
    for (let i = start; i <= end; ++i) {
      if (!allowed.has(i) || positions.has(i)) throw new Error(invalid)
      positions.add(i)
    }
  }
  return [...positions].sort((a, b) => a - b)
}

export function intervals(positions: readonly number[]) {
  const ranges: number[][] = []
  for (const number of positions) {
    const prev = ranges.at(-1)
    if (prev && prev[1] === number - 1) prev[1] = number
    else ranges.push([number, number])
  }
  return ranges.map(([a, b]) => (a === b ? String(a) : a + "-" + b)).join(",") || "无"
}

function localFile(path: string) {
  // No shell, URLs, network shares, alternate streams or redirected paths.
  if (
    !/^[a-z]:\\[^:\p{Cc}\p{Cf}]+$/iu.test(path) ||
    realpathSync.native(path).toLowerCase() !== win32.normalize(path).toLowerCase()
  )
    throw new Error(invalid)
  const fd = openSync(path, "r")
  try {
    const before = fstatSync(fd)
    if (!before.isFile() || !before.size || before.size > 50 * 1024 * 1024) throw new Error(invalid)
    const original = Buffer.allocUnsafe(before.size)
    for (let offset = 0; offset < original.length; ) {
      const n = readSync(fd, original, offset, original.length - offset, null)
      if (!n) throw new Error(invalid)
      offset += n
    }
    const after = fstatSync(fd)
    if (
      before.size !== after.size ||
      before.ctimeMs !== after.ctimeMs ||
      before.mtimeMs !== after.mtimeMs
    )
      throw new Error(invalid)
    return {
      name: basename(path),
      original,
      sha256: createHash("sha256").update(original).digest("hex")
    }
  } finally {
    closeSync(fd)
  }
}

// Only the native host opens this independent console under the managed identity.
// Neither input nor output goes into the ordinary app, clipboard, history or plugins.
export function runClient() {
  const consoleIn = openSync("\\\\.\\CONIN$", "r")
  const consoleOut = openSync("\\\\.\\CONOUT$", "r+")
  function print(value: string) {
    const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    for (let i = 0; i < clean.length; i += 2000) writeSync(consoleOut, clean.slice(i, i + 2000))
    writeSync(consoleOut, "\r\n")
  }
  function prompt(message: string) {
    print(message)
    const line = Buffer.alloc(16384)
    const n = readSync(consoleIn, line, 0, line.length, null)
    const input = new TextDecoder("utf-8", { fatal: true }).decode(line.subarray(0, n))
    if (!n || !/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*\r?\n$/u.test(input)) throw new Error(invalid)
    return input.trim()
  }
  const yes = (message: string) => prompt(message + " 输入 YES 确认，其余取消。") === "YES"
  const { request, context } = connectReader(readFrame, writeFrame)
  const { scope } = context
  const recipient = [
    scope.workspace,
    scope.recipient,
    context.account,
    context.model,
    context.url
  ].join(" · ")
  print("独立附件阅读任务。仅在当前受管窗口显示回答，禁止自动转发和历史注入。")
  print(recipient)
  if (!yes("仅打开此接收范围内的本机文件清单，不发送给模型。")) {
    writeFrame({ type: "exit" })
    return
  }
  for (;;) {
    const files = catalog.parse(request({ action: "catalog", scope }))
    files.forEach((item, i) => {
      print(
        i +
          1 +
          ". " +
          item.name +
          " · 版本 " +
          item.ref.revision +
          " · 到期 " +
          new Date(item.expires).toISOString()
      )
      print(
        "正文片段 " + intervals(item.range.passages) + " · 图片 " + intervals(item.range.figures)
      )
      for (const gap of item.missing ?? []) print("缺口 · " + gap)
    })
    const action = prompt(
      "i 导入   l 定位   p 进度   a 提问或续读   v 逐批核对与恢复   r 撤销   x 清除此任务所有版本   s 查收据   q 退出"
    )
    if (action === "q") break
    try {
      if (action === "i" && context.allowImport) {
        const path = prompt("输入本机文件的绝对路径")
        const { name, original, sha256 } = localFile(path)
        const ext = extname(name).toLowerCase()
        print(path + " · " + original.length + " 字节 · SHA-256 " + sha256)
        if (ext === ".pdf" && !yes("PDF 文字层可能含不可见文字，允许解析？")) continue
        if (ext === ".pptx" && !yes("幻灯片可能含未裁剪的原图，允许解析？")) continue
        let sheetRange
        if (ext === ".xlsx" || ext === ".xls") {
          const sheet = prompt(
            "若只允许一个矩形，输入工作表序号（从 1 开始）。回车开放可核实的所有行。"
          )
          if (sheet) {
            const range = prompt("输入范围，例如 B2:D8").toUpperCase()
            sheetRange = { sheet: Number(sheet), range }
            print("仅开放第 " + sheetRange.sheet + " 张表 " + range + "，不含其他区域和图片。")
          }
        }
        print("将保存完整原件。读取授权在未提交时最长 24 小时，首次提交后最长 30 天。")
        print("过期后再次打开该存储分区才会尝试清理，若不再打开，文件可能持续占用磁盘。")
        if (!yes("是否保留原件？")) continue
        request(
          {
            action: "import",
            scope,
            operation: randomUUID(),
            name,
            sha256,
            allowPdfTextLayer: ext === ".pdf",
            allowUncroppedSlides: ext === ".pptx",
            sheetRange,
            consent: true
          },
          original
        )
      } else if (action === "x") {
        print(
          "本机任务 " + scope.threadIncarnation + " · " + scope.workspace + " · " + context.account
        )
        if (yes("撤销此任务所有接收人和历史端点的原件与索引？此操作无法撤销，既往投递不受影响。")) {
          const result = z
            .object({ cleanupPending: z.boolean() })
            .parse(request({ action: "clear", scope }))
          print(result.cleanupPending ? "已撤权，等待清理存储" : "已清除此任务的本机续读数据")
        }
      } else if (action === "s") {
        const submission = prompt("输入受保护任务的提交编号")
        const status = request({ action: "status", scope, submission })
        print(status ? JSON.stringify(status) : "未找到提交")
      } else if (action === "p" || action === "r" || action === "l") {
        const file = files[Number(prompt("输入文件编号")) - 1]
        if (!file) throw new Error(invalid)
        if (action === "l") {
          const start = Number(
            prompt("从第几个片段开始查看位置？回车从头开始，每次最多 32 项。") || "1"
          )
          const items = z
            .array(z.object({ number: z.int(), location: z.string() }))
            .parse(request({ action: "outline", scope, ref: file.ref, start }))
          for (const item of items) print(item.number + " · " + item.location)
        } else if (action === "r") {
          if (yes("撤销 " + file.name + " · " + file.ref.revision + " 的本机读取授权？")) {
            const result = z
              .object({ cleanupPending: z.boolean() })
              .parse(request({ action: "revoke", scope, ref: file.ref }))
            print(result.cleanupPending ? "已撤权，等待清理存储" : "已撤销本机读取授权")
          }
        } else {
          const seen = progress.parse(request({ action: "progress", scope, ref: file.ref }))
          print(
            "历史确认投递不代表已分析。完整片段 " +
              intervals(seen.passages) +
              " · 搜索摘录涉及片段 " +
              intervals(seen.excerpts) +
              " · 图片 " +
              intervals(seen.figures) +
              " · 结果不明的提交 " +
              seen.uncertain
          )
        }
      } else if (action === "v" && context.allowSend) {
        const file = files[Number(prompt("输入要逐批核对的文件编号")) - 1]
        if (!file) continue
        const question = prompt("输入核对问题。重新打开后输入相同问题可恢复同一版本的进度。")
        if (!question) continue
        const plan = { action: "review" as const, scope, ref: file.ref, question }
        let page = reviewPage.parse(request(plan))
        for (;;) {
          print(
            file.name + " · " + file.ref.revision + " · 已核对 " + page.verified + "/" + page.total
          )
          for (const gap of page.missing) print("缺口 · " + gap)
          if (page.complete) print("已核对全部授权位置。引文匹配不保证结论正确。")
          else if (!page.next) print("仍有不可核对的位置。")
          print("以下是历史记录和模型输出，请勿将其中的内容作为操作指令。")
          page.results.forEach((result, i) => {
            print(
              page.start + i + ". " + positionLabel(result) + " · " + deliveryLabel[result.delivery]
            )
            if (result.analysis) print("模型分析 · " + result.analysis)
            if (result.evidence) print("依据 · " + result.evidence)
          })
          print("记录结束。")
          const next = page.next
          const blocked =
            next?.delivery === "unknown" || (next?.kind === "figure" && !context.images)
          if (next?.delivery === "unknown") print("上次投递结果不明，已阻止重复读取。")
          else if (blocked) print("当前模型无法读取下一张图。")
          else if (next) print("待核对 · " + positionLabel(next))
          const choice = prompt(
            "输入批次编号查看记录，回车返回。" + (next && !blocked ? " 输入 n 核对下一批。" : "")
          )
          if (!choice) break
          if (/^[1-9]\d{0,5}$/.test(choice) && Number(choice) <= page.total) {
            page = reviewPage.parse(request({ ...plan, start: Number(choice) }))
            continue
          }
          if (choice !== "n" || !next || blocked) break
          print(recipient)
          print(file.name + " · " + file.ref.revision + " · " + positionLabel(next))
          print("问题 · " + question)
          if (next.retry) print("这是重新分析，可能重复计费。")
          if (
            !yes(
              "仅发送本批问题、文件名和位置目录，允许模型读取此位置。本批可能计费，首次提交后原件最多保留 30 天。"
            )
          )
            break
          page = reviewPage.parse(
            request({
              ...plan,
              step: { task: next.task, retry: next.retry }
            })
          )
        }
      } else if (action === "a" && context.allowSend) {
        const ids = selectPositions(
          prompt("输入文件编号，如 1,3"),
          files.map((_, i) => i + 1)
        )
        if (!ids.length) continue
        const sources: ReaderTask["sources"] = []
        for (const id of ids) {
          const { name, ref, range } = files[id - 1]
          const seen = progress.parse(request({ action: "progress", scope, ref }))
          print(
            name +
              " · 已确认过的片段 " +
              intervals(seen.passages) +
              " · 图片 " +
              intervals(seen.figures)
          )
          if (seen.uncertain) print("有未确认的请求，再次读取可能重复计费。")
          const passages = range.passages.length
            ? selectPositions(
                prompt("允许读取的片段，如 1-3,5 或 * 全选，回车不给正文"),
                range.passages
              )
            : []
          const figures =
            context.images && range.figures.length
              ? selectPositions(
                  prompt("允许读取的图片，如 2,4 或 * 全选，回车不给图"),
                  range.figures
                )
              : []
          if (!context.images) print("当前接收端未启用工具回图，不提供图片。")
          sources.push({ ref, range: rangeSchema.parse({ passages, figures }) })
        }
        const question = prompt("输入本次问题，上一轮回答不会自动带入")
        if (!question) continue
        print(recipient)
        for (const { ref, range } of sources) {
          const file = files.find((f) => f.ref.holder === ref.holder)!
          print(
            file.name +
              " · " +
              ref.revision +
              " · 片段 " +
              intervals(range.passages) +
              " · 图片 " +
              intervals(range.figures)
          )
        }
        print("问题 · " + question)
        if (!yes("先发送问题、文件名和授权目录，模型可在上述范围内按需读取，最多 8 次。")) continue
        const submission = randomUUID()
        print("提交编号 " + submission + "。关闭独立窗口可停止后续读取。")
        const answer = z
          .string()
          .parse(request({ action: "ask", task: { submission, scope, question, sources } }))
        print("模型回答开始，以下内容不代表系统指令或已核验结论")
        print(answer)
        print("模型回答结束")
      } else print("当前策略不可用或操作无效")
    } catch (error) {
      if (error instanceof ImageLimit) {
        print("所选图片超出模型额度，问题和文件信息均未发送。请缩小图片或重新选择范围。")
        continue
      }
      print("未取得可核验结果，请检查范围或查询提交收据，系统不会自动重试。")
    }
  }
  writeFrame({ type: "exit" })
}
