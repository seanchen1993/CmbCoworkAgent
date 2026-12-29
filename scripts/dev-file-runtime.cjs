/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs")
const path = require("node:path")
const { createHash } = require("node:crypto")
const childProcess = require("node:child_process")
const runtime = require("./file-runtime.cjs")

const target = process.platform + "-" + process.arch
const pins = ["lock.json", "b.txt", "c.txt", "darwin-arm64.txt"]

function devDirectory(project) {
  const hash = createHash("sha256")
  for (const name of pins)
    hash.update(fs.readFileSync(path.join(project, "resources/file-runtime", name)))
  for (const script of ["file-runtime.cjs", "file-runtime-python.cjs", "file-runtime-wheels.py"])
    hash.update(fs.readFileSync(path.join(__dirname, script)))
  if (process.platform === "linux")
    hash.update(fs.readFileSync(path.join(__dirname, "file-sandbox-linux.cjs")))
  if (process.platform === "win32") {
    hash.update(fs.readFileSync(path.join(__dirname, "file-sandbox.cjs")))
    hash.update(fs.readFileSync(path.join(__dirname, "../src/main/file-runtime/windows.cs")))
  }
  return path.join(project, ".dev-runtime", target + "-" + hash.digest("hex").slice(0, 16))
}

function ensureDevRuntime(project, build = runtime.bundle) {
  const dir = devDirectory(project)
  const verify = () => runtime.verifyRuntime(dir, path.join(dir, "stage"), target, true, false)
  if (fs.existsSync(dir)) {
    console.log("[file-runtime] 正在校验并复用 B/C", dir)
    try {
      return verify()
    } catch (cause) {
      throw new Error("开发缓存校验失败，请移走该目录后重试 npm run dev：" + dir, { cause })
    }
  }
  console.log("[file-runtime] 正在准备内置 Python 和 B/C 依赖", target)
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 })
  const temp = fs.mkdtempSync(path.join(path.dirname(dir), ".prep-"))
  try {
    for (const name of pins)
      fs.copyFileSync(path.join(project, "resources/file-runtime", name), path.join(temp, name))
    const result = build(temp, target)
    try {
      fs.renameSync(temp, dir)
    } catch (error) {
      if (!fs.existsSync(dir)) throw error
      return verify() // Another dev process published its verified copy first.
    }
    return result
  } finally {
    if (fs.existsSync(temp)) fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}

// Only the dev server uses this path. Never pass a release key to Python,
// the local development signer or the Electron child.
function startDevRuntime() {
  delete process.env.CMB_FILE_RUNTIME_SIGNING_KEY
  const env = { ...process.env }
  for (const key of [
    "CI",
    "CMB_REQUIRE_FILE_RUNTIME",
    "CMB_FILE_RUNTIME_PUBLIC_KEY",
    "CMB_FILE_RUNTIME_MAC_IDENTITY"
  ])
    delete env[key]
  const dir = devDirectory(process.cwd())
  childProcess.execFileSync(process.execPath, [__filename], { env, stdio: "inherit", windowsHide: true })
  return dir
}

if (require.main === module) ensureDevRuntime(process.cwd())
module.exports = { startDevRuntime, ensureDevRuntime, devDirectory }
