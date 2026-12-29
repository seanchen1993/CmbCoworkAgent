/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict")
const { createHash } = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const AdmZip = require("adm-zip")

// The same reviewed payload is used by dev, DEB and portable builds. No host
// bwrap, setuid files, symlinks, network or compiler required to unpack it.
const digest = "f7d2dbbe02249a83c3f38d46d00f7d9d0f7045ff5812b91d351be8206d096217"
const hash = data => createHash("sha256").update(data).digest("hex")

function payload() {
  const data = fs.readFileSync(path.join(__dirname, "../resources/file-runtime/linux-x64.zip"))
  assert.equal(hash(data), digest, "Linux sandbox archive checksum mismatch")
  return new AdmZip(data).getEntries()
}

function install(stage) {
  fs.mkdirSync(path.join(stage, "file-sandbox"))
  const files = {}
  for (const entry of payload()) {
    const name = "file-sandbox/" + entry.entryName
    const file = path.join(stage, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const bytes = entry.getData()
    fs.writeFileSync(file, bytes, { flag: "wx", mode: entry.entryName === "bin/bwrap" ? 0o755 : 0o644 })
    files[name] = hash(bytes)
  }
  return files
}

function verify(files) {
  for (const entry of payload())
    assert.equal(files["file-sandbox/" + entry.entryName], hash(entry.getData()),
      "Rebuild Linux runtime with the pinned file sandbox: " + entry.entryName)
}

module.exports = { install, verify }
