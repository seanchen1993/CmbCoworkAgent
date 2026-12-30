import { FILE_PROGRAM_INPUT_BYTES, FILE_PROGRAM_INPUT_MIB, FILE_OUTPUT_MIB, FILE_REPORT_BYTES } from "../../shared/file-program-limits"
import { withRuntimeSnapshot, type TurnSnapshots } from "./trust"
import { linuxStartupFailure, runtimeFailure, RuntimeFailure } from "./failure"
import { runWindowsProgram } from "./windows"
import { runMacosProgram } from "./macos"
import { spawn } from "node:child_process"
import { bwrap, canRunFileProgram, libs } from "./platform"
import fsp, {
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  rmdir,
  unlink,
  writeFile
} from "node:fs/promises"
import { join, relative, isAbsolute } from "node:path"
import launcher from "./isolated.py?raw"
import staticPdf from "./static-pdf.py?raw"

export const outputFormats = [
  "csv",
  "tsv",
  "json",
  "jsonl",
  "pdf",
  "txt",
  "png",
  "jpg",
  "jpeg",
  "xlsx",
  "docx",
  "pptx"
] as const
export type Runtime = {
  generation: string
  root: string
  python: string
  extra?: string
  readSid?: string
}
export type Program = {
  printLimit?: typeof FILE_REPORT_BYTES
  source: string
  inputs: { as: string; bytes: Uint8Array; format: string }[]
  outputs: { key: string; format: string }[]
}

export { canRunFileProgram }
const mib = 1024 ** 2

export class ProgramFailure extends Error {}

// Check jobs only inspect outputs. Keep their tighter budget; windows.cs enforces
// the same deadlines inside the job supervisor, independently of Electron.
export const sandboxMs = (check: boolean) => check ? 60_000 : 300_000

// Only fixed facts from the launcher protocol can reach the model.
export function sandboxFailure(code: number | null, check: boolean, signal?: NodeJS.Signals | null) {
  const stage = check ? "产物复核" : "脚本执行"
  const cpu = check ? 45 : 240
  const limit = (reason: string) => new ProgramFailure("limit_exceeded · " + stage + reason)
  if (code === 75) return limit("超过 " + sandboxMs(check) / 1000 + " 秒，请缩小单次处理范围")
  if (code === 76) return limit("累计写入超过 384 MiB，请减少中间文件或输出")
  if (code === 72) return limit("内存不足，请分块读取或处理")
  if (code === 74) return limit("的报告超过 65536 字节，请精简 report() 返回值")
  if (code === 77 || signal === "SIGXFSZ") return limit("写入单个文件超过 " + FILE_OUTPUT_MIB + " MiB，请缩小输出")
  if (code === 79) return limit("的 Office 文件解压后超过 128 MiB，请拆分输出")
  if (code === 78) return limit("临时空间不足，请减少临时文件")
  if (signal === "SIGXCPU") return limit("超过 CPU 时间上限 " + cpu + " 秒，请减少计算量")
  if (code === 0xc0000044 || signal === "SIGKILL")
    return limit("被系统终止，CPU 上限 " + cpu + " 秒，内存上限 1 GiB，请分批处理")
  if (check) return new ProgramFailure("verification_failed")
  if (code === 71) return new ProgramFailure("missing_module")
  if (code === 73) return new ProgramFailure("permission_denied")
  return new ProgramFailure("program_error")
}

// bubblewrap returns 128 + WTERMSIG for its child, unlike a direct spawn.
export function bubblewrapFailure(code: number | null, check: boolean, killed: NodeJS.Signals | null) {
  const childSignal = code === 137 ? "SIGKILL" : code === 152 ? "SIGXCPU" : code === 153 ? "SIGXFSZ" : null
  return sandboxFailure(code, check, killed ?? childSignal)
}

// Treat the entire diagnostic as untrusted, even when the launcher wrote it.
const hints: Record<string, string> = {
  NameError: "变量未定义，请检查拼写、导入及本步初始化",
  UnboundLocalError: "局部变量在赋值前被使用",
  SyntaxError: "检查语法、引号和括号",
  IndentationError: "检查代码块缩进",
  TabError: "请统一缩进",
  TypeError: "请核对参数类型和接口签名",
  ValueError: "检查输入值和文件格式",
  KeyError: "键不存在，请核对键名或输入别名",
  IndexError: "索引越界，请检查长度与从零开始的下标",
  AttributeError: "对象缺少该属性，请核对对象类型和库接口",
  ModuleNotFoundError: "请核对可用模块和导入名",
  ImportError: "检查内置库名称及导入的成员",
  FileNotFoundError: "文件或目录不存在，读取原件用 inputs，临时文件用 tempfile.TemporaryFile()，生成文件需声明 outputs 并写入 output(key)",
  FileExistsError: "文件名冲突或无法创建临时目录，中间文件用 tempfile.TemporaryFile()，交付用 output(key)",
  PermissionError: "使用 tempfile.TemporaryFile() 存放中间文件，交付或预览只写声明的 output(key) 路径",
  UnicodeDecodeError: "检查文件编码或先用二进制模式读取",
  ZeroDivisionError: "除数为零",
  OverflowError: "数值超出支持范围",
  PdfReadError: "请检查 PDF 格式和加密状态",
  BadZipFile: "无法读取 ZIP 容器，请核对文件格式或完整性",
  JSONDecodeError: "无法解码 JSON，请核对数据格式",
  ParseError: "解析失败，请核对数据格式",
  InvalidFileException: "当前库无法读取该文件格式",
  UnidentifiedImageError: "无法识别图像格式",
  Exception: "请检查此行使用的参数与数据格式"
}

// Only known runtime types and identifiers already used in the submitted
// statement can appear in a receipt. Never interpolate raw exception messages.
const diagnosticTypes = new Set([
  "str", "int", "float", "bool", "list", "dict", "set", "tuple", "bytes", "bytearray",
  "NoneType", "module", "function", "generator", "date", "time", "datetime", "timedelta",
  "Decimal", "Path", "PosixPath", "WindowsPath", "DataFrame", "Series", "Timestamp", "NaTType",
  "ndarray", "int64", "int32", "float32", "bool_", "Worksheet", "ReadOnlyWorksheet",
  "Workbook", "Cell", "ReadOnlyCell", "MergedCell", "EmptyCell", "Document", "Paragraph",
  "Table", "Presentation", "Slide", "PdfReader", "PageObject", "Page", "Image"
])
function scriptReason(kind: string, info: Record<string, unknown>, source: string, line: number) {
  const identifier = (value: unknown): value is string =>
    typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(value)
  if (kind === "TypeError" && identifier(info.jsonType))
    return (diagnosticTypes.has(info.jsonType) ? info.jsonType : "该对象") +
      " 无法序列化为 JSON，可转换为基础类型或使用 print()"
  // Python 3.12 f-strings can nest quotes. Fall back instead of guessing a token.
  if (/\b(?:fr?|rf)["']/i.test(source)) return hints[kind]
  // Ignore comments and quoted data, including multiline strings. Preserve line numbers.
  const code = source.replace(/("""|'''|"|')(?:\\[\s\S]|(?!\1)[^\\])*(?:\1|$)|#[^\r\n]*/g,
    value => value.replace(/[^\r\n]/g, " ")).split(/\r\n?|\n/)[line - 1]
  if (kind === "AttributeError" && identifier(info.member) &&
    new RegExp("\\." + info.member + "\\b").test(code)) {
    const owner = identifier(info.owner) && diagnosticTypes.has(info.owner) ? info.owner : "对象"
    return owner + " 没有属性 " + info.member
  }
  if (kind === "TypeError" && identifier(info.keyword) &&
    new RegExp("\\b" + info.keyword + "\\s*=(?!=)").test(code))
    return "接口不接受关键字参数 " + info.keyword
  if (kind === "ModuleNotFoundError" && identifier(info.module) &&
    new RegExp("\\b(?:from|import)\\s+" + info.module + "\\b").test(code))
    return "找不到模块 " + info.module + "，请核对可用模块"
  return hints[kind]
}
class ScriptFailure extends ProgramFailure {}
export function programErrorCode(error: unknown): string {
  return error instanceof ProgramFailure ? error.message : "runtime_unavailable"
}

export function requireValid(ok: unknown, code = "invalid_request"): asserts ok {
  if (!ok) throw new ProgramFailure(code)
}

function validate(request: Program) {
  requireValid(Buffer.byteLength(request.source) <= 128 * 1024, "limit_exceeded · 脚本超过 128 KiB")
  requireValid(request.inputs.length <= 32 && request.outputs.length <= 4,
    "limit_exceeded · 单次最多 32 份输入、4 份输出")
  requireValid(
    request.inputs.reduce((n, v) => n + v.bytes.byteLength, 0) <= FILE_PROGRAM_INPUT_BYTES,
    "limit_exceeded · 输入合计超过 " + FILE_PROGRAM_INPUT_MIB + " MiB"
  )
  for (const names of [request.inputs.map((v) => v.as), request.outputs.map((v) => v.key)]) {
    requireValid(
      new Set(names).size === names.length &&
        names.every((name) => /^[A-Za-z0-9_-]{1,64}$/.test(name))
    )
  }
  requireValid(request.inputs.every((v) => /^[a-zA-Z0-9]{1,16}$/.test(v.format)))
  requireValid(request.outputs.every((v) => outputFormats.some((f) => f === v.format)))
}

async function launch(
  runtime: Runtime,
  dir: string,
  inputs: string[],
  outputs: string[],
  check: boolean,
  signal: AbortSignal
) {
  const python = relative(runtime.root, runtime.python)
  requireValid(python && !python.startsWith("..") && !isAbsolute(python), "runtime_unavailable")
  const args = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    libs,
    libs,
    "--ro-bind",
    "/lib64",
    "/lib64",
    "--ro-bind",
    runtime.root,
    "/base",
    "--size",
    String(128 * mib),
    "--tmpfs",
    "/tmp",
    "--chdir",
    "/tmp"
  ]
  // On split-/usr systems (e.g. UOS) the ABI libraries are not all in /lib.
  // Mount just those SONAMEs, never the host's entire /usr tree.
  for (const soname of ["libstdc++.so.6", "libgcc_s.so.1", "libz.so.1", "libcrypt.so.1"]) {
    const library = "/usr" + libs + "/" + soname
    args.push("--ro-bind-try", library, library)
  }
  if (runtime.extra) args.push("--ro-bind", runtime.extra, "/extra")
  for (const file of ["job", ...inputs]) args.push("--ro-bind", join(dir, file), "/" + file)
  for (const file of outputs) args.push(check ? "--ro-bind" : "--bind", join(dir, file), "/" + file)
  if (!check) args.push("--bind", join(dir, "report"), "/report")
  args.push(
    "--remount-ro",
    "/",
    "--",
    "/base/" + python,
    "-I",
    "-B",
    "-S",
    "-c",
    launcher,
    check ? "check" : "run"
  )
  requireValid(!signal.aborted, "cancelled")
  await new Promise<void>((resolve, reject) => {
    const child = spawn(join(runtime.root, bwrap), args, {
      cwd: "/",
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        LANG: "C.UTF-8",
        HOME: "/tmp",
        TMPDIR: "/tmp",
        OPENBLAS_NUM_THREADS: "1",
        OMP_NUM_THREADS: "1",
        MKL_NUM_THREADS: "1"
      }
    })
    const stop = () => child.kill("SIGKILL")
    let timedOut = false
    const expire = () => {
      timedOut = true
      stop()
    }
    let timer = setTimeout(expire, 20_000)
    signal.addEventListener("abort", stop, { once: true })
    let ready = false
    let diagnostic = ""
    let failed: string | undefined
    // Only the trusted bootstrap writes the NUL delimiter, before redirecting
    // stderr to the same null device as stdout and entering the script.
    child.stderr.on("data", (bytes: Buffer) => {
      if (!ready && bytes.includes(0)) {
        ready = true
        clearTimeout(timer)
        timer = setTimeout(expire, sandboxMs(check))
      }
      else if (!ready && diagnostic.length < 2048)
        diagnostic += bytes.toString("utf8", 0, 2048 - diagnostic.length)
    })
    child.on("error", (error: NodeJS.ErrnoException) => {
      failed = error.code || "spawn"
    })
    child.once("close", (code, killed) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", stop)
      if (signal.aborted) reject(new ProgramFailure("cancelled"))
      else if (timedOut) reject(ready ? sandboxFailure(75, check) : new RuntimeFailure("timeout"))
      else if (failed || !ready) reject(linuxStartupFailure(diagnostic, code, failed))
      else if (code === 0) resolve()
      else reject(bubblewrapFailure(code, check, killed))
    })
  })
}

// Shared /dev/shm can span PID namespaces. Only reclaim marked directories
// from our own namespace/user after the kernel confirms that the PID is gone.
export async function reclaimFileJobs(base: string, namespace: string, uid: number) {
  const prefix = "cmb-file-v1-" + namespace + "-"
  for (const name of await readdir(base)) {
    if (!name.startsWith(prefix)) continue
    const match = /^([1-9][0-9]{0,7})-[A-Za-z0-9]{6}$/.exec(name.slice(prefix.length))
    if (!match) continue
    try {
      process.kill(Number(match[1]), 0)
      continue
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue
    }
    const dir = join(base, name)
    try {
      const info = await fsp.lstat(dir)
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) continue
      const entries = await readdir(dir)
      if (!entries.includes(".owner") || entries.length > 40) continue
      for (const entry of entries) {
        if (entry === "scratch" && namespace.startsWith("macos")) {
          const scratch = await fsp.lstat(join(dir, entry))
          if (!scratch.isDirectory() || scratch.uid !== uid) throw Error()
          continue
        }
        if (!/^(?:\.owner|job|report|(?:in|out)\d{1,2}\.[a-zA-Z0-9]{1,16})$/.test(entry))
          throw Error()
        const file = await fsp.lstat(join(dir, entry))
        if (
          !file.isFile() ||
          file.uid !== uid ||
          file.nlink !== 1 ||
          (entry === ".owner" && file.size !== name.length)
        )
          throw Error()
      }
      if ((await readFile(join(dir, ".owner"), "utf8")) !== name) continue
      for (const entry of entries) {
        if (entry === "scratch") await rm(join(dir, entry), { recursive: true, force: true })
        else if (entry !== ".owner") await unlink(join(dir, entry))
      }
      await unlink(join(dir, ".owner"))
      await rmdir(dir)
    } catch {
      // Incomplete ownership evidence or another app instance already cleaned it.
    }
  }
}

// Only pre-created regular files are writable outside the private tmpfs.
// Parent directories never cross the mount boundary. Reports stay file-backed.
export async function runFileProgram(
  runtime: Runtime,
  request: Program,
  signal: AbortSignal,
  snapshots?: TurnSnapshots,
  onLaunch?: () => void,
  progress?: (step: string) => void
): Promise<{ report: unknown; artifacts: { key: string; format: string; bytes: Uint8Array }[] }> {
  validate(request)
  requireValid(!signal.aborted, "cancelled")
  requireValid(canRunFileProgram(), "runtime_unavailable")
  const launch = async (sealed: Runtime) => {
    onLaunch?.()
    signal.throwIfAborted()
    const run =
      process.platform === "win32"
        ? runWindowsProgram
        : process.platform === "darwin"
          ? runMacosProgram
          : runLinuxProgram
    try {
      const result = await run(sealed, request, signal)
      const pdfs = result.artifacts.filter((item) => item.format === "pdf")
      if (pdfs.length) {
        signal.throwIfAborted()
        // Do not deliver arbitrary PDF objects, scripts or attachments. A
        // separate job sees only the PDFs and cannot import the user's script.
        try {
          const exported = await run(
            sealed,
            {
              source: staticPdf,
              inputs: pdfs.map((item) => ({
                as: item.key,
                format: item.format,
                bytes: item.bytes
              })),
              outputs: pdfs.map(({ key, format }) => ({ key, format }))
            },
            signal
          )
          for (const [i, pdf] of pdfs.entries()) pdf.bytes = exported.artifacts[i].bytes
        } catch (error) {
          if (error instanceof RuntimeFailure) throw error
          if (error instanceof ProgramFailure && error.message.startsWith("limit_exceeded · "))
            throw new ProgramFailure(error.message.replace("脚本执行", "PDF 静态化"))
          throw new ProgramFailure(signal.aborted ? "cancelled" : "verification_failed")
        }
      }
      return result
    } catch (error) {
      // A script error does not invalidate the runtime. The next launch
      // checks the sealed inventory and authenticates changed files.
      if (error instanceof ProgramFailure) {
        if (error instanceof ScriptFailure || error.message.startsWith("limit_exceeded · ") ||
            ["program_error", "missing_module", "permission_denied", "verification_failed"].includes(error.message))
          return error
        throw error
      }
      throw runtimeFailure("work", error)
    }
  }
  const result = await (
    snapshots
      ? snapshots.run(runtime, signal, launch, progress)
      : withRuntimeSnapshot(runtime, signal, launch)
  ).catch((error) => {
    if (signal.aborted) throw new ProgramFailure("cancelled")
    throw error
  })
  if (result instanceof ProgramFailure) throw result
  return result
}

async function runLinuxProgram(runtime: Runtime, request: Program, signal: AbortSignal) {
  const namespace = /^pid:\[(\d+)\]$/.exec(await readlink("/proc/self/ns/pid"))?.[1]
  requireValid(namespace && process.getuid, "runtime_unavailable")
  await reclaimFileJobs("/dev/shm", namespace, process.getuid())
  const dir = await mkdtemp("/dev/shm/cmb-file-v1-" + namespace + "-" + process.pid + "-")
  try {
    await writeFile(join(dir, ".owner"), dir.slice("/dev/shm/".length), { flag: "wx" })
    return await runPreparedProgram(runtime, request, signal, dir, launch, (name) => "/" + name)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export type Launcher = typeof launch
export async function runPreparedProgram(
  runtime: Runtime,
  request: Program,
  signal: AbortSignal,
  dir: string,
  launch: Launcher,
  absolutePath: (name: string) => string
) {
  const inputs = request.inputs.map((v, i) => "in" + i + "." + v.format)
  const outputs = request.outputs.map((v, i) => "out" + i + "." + v.format)
  const job = {
    printLimit: request.printLimit,
    source: request.source,
    inputs: Object.fromEntries(request.inputs.map((v, i) => [v.as, absolutePath(inputs[i])])),
    outputs: Object.fromEntries(request.outputs.map((v, i) => [v.key, absolutePath(outputs[i])]))
  }
  for (const [i, file] of inputs.entries())
    await writeFile(join(dir, file), request.inputs[i].bytes)
  for (const file of outputs) await writeFile(join(dir, file), "")
  await writeFile(join(dir, "job"), JSON.stringify(job))
  await writeFile(join(dir, "report"), "null")
  async function collect(name: string, max: number) {
    const path = join(dir, name)
    const stat = await fsp.lstat(path)
    requireValid(stat.isFile() && stat.nlink === 1 && stat.size > 0, "verification_failed")
    requireValid(stat.size <= max, name === "report"
      ? "limit_exceeded · 报告超过 " + max + " 字节，请精简 report() 返回值"
      : "limit_exceeded · 单个输出超过 " + FILE_OUTPUT_MIB + " MiB，请缩小输出")
    return readFile(path)
  }
  try {
    await launch(runtime, dir, inputs, outputs, false, signal)
  } catch (error) {
    if (
      !(error instanceof ProgramFailure) ||
      !["program_error", "missing_module", "permission_denied"].includes(error.message)
    )
      throw error
    const info = await collect("report", 1024)
      .then((b) => JSON.parse(b.toString("utf8")))
      .catch(() => null)
    if (!Number.isInteger(info?.line) || info.line < 1 || info.line > request.source.split(/\r\n?|\n/).length)
      throw error
    const kind =
      typeof info.kind === "string" && Object.hasOwn(hints, info.kind) ? info.kind : "Exception"
    throw new ScriptFailure(
      error.message + " · 第 " + info.line + " 行 " + kind + "，" +
        scriptReason(kind, info, request.source, info.line)
    )
  }
  const data = await collect("report", 65536)
  let report: unknown
  try {
    report = JSON.parse(data.toString("utf8"))
    JSON.stringify(report)
  } catch {
    throw new ProgramFailure("verification_failed")
  }
  const artifacts: { key: string; format: string; bytes: Buffer }[] = []
  for (const [i, file] of outputs.entries()) {
    artifacts.push({ ...request.outputs[i], bytes: await collect(file, FILE_OUTPUT_MIB * mib) })
  }
  if (outputs.length) {
    await writeFile(join(dir, "job"), JSON.stringify({ outputs: job.outputs }))
    await launch(runtime, dir, [], outputs, true, signal)
    for (const [i, file] of outputs.entries()) {
      requireValid(artifacts[i].bytes.equals(await collect(file, FILE_OUTPUT_MIB * mib)), "verification_failed")
    }
  }
  requireValid(!signal.aborted, "cancelled")
  return { report, artifacts }
}
