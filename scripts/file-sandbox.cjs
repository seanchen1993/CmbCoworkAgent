// Build tooling only. Pin the exact Windows launcher bytes in the main bundle.
const fs = require("node:fs")
const path = require("node:path")
const { createHash } = require("node:crypto")
const { execFileSync } = require("node:child_process")
const launcher = "file-sandbox/sandbox.exe"
const source = path.resolve(__dirname, "../src/main/file-runtime/windows.cs")

// A valid old signature alone cannot guarantee the current timeouts / exit codes.
function sourceHash() {
  return createHash("sha256").update(fs.readFileSync(source, "utf8").replace(/\r\n/g, "\n")).digest("hex")
}

function verify(manifest) {
  const pin = manifest.files?.[launcher] ?? ""
  if (!/^[0-9a-f]{64}$/.test(pin) || manifest.sandboxSource !== sourceHash())
    throw new Error("Rebuild Windows runtime with the current file sandbox. Move the old stage aside and run npm run bundle:file-runtime on Windows.")
  return pin
}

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
      source
    ],
    { cwd: dir, windowsHide: true, timeout: 30000, stdio: "inherit" }
  )
  return createHash("sha256").update(fs.readFileSync(path.join(stage, launcher))).digest("hex")
}

module.exports = { compile, launcher, sourceHash, verify }
