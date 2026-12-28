// Build tooling only. Pin the exact Windows launcher bytes in the main bundle.
const fs = require("node:fs")
const path = require("node:path")
const { createHash } = require("node:crypto")
const { execFileSync } = require("node:child_process")
const launcher = "file-sandbox/sandbox.exe"

function compile(stage) {
  const dir = path.join(stage, "file-sandbox")
  fs.mkdirSync(dir)
  const compiler = path.join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe")
  execFileSync(
    compiler,
    [
      "-noconfig",
      "-nologo",
      "-platform:x64",
      "-r:System.dll",
      "-out:sandbox.exe",
      path.resolve(__dirname, "../src/main/file-runtime/windows.cs")
    ],
    { cwd: dir, windowsHide: true, timeout: 30000, stdio: "inherit" }
  )
  return createHash("sha256").update(fs.readFileSync(path.join(stage, launcher))).digest("hex")
}

module.exports = { compile, launcher }
