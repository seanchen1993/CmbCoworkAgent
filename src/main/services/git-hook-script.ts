import { standaloneHookRouting } from "../storage-management/hook-routing"

export function buildHookHelperScript(
  root: string,
  control?: string,
  datasetId?: string,
  identity?: string
): string {
  return `#!/usr/bin/env node
/* eslint-disable no-console */
const fs = require("fs")
const os = require("os")
const path = require("path")
const crypto = require("crypto")
const childProcess = require("child_process")

${standaloneHookRouting(root, control, datasetId, identity)}
const CURRENT_SNAPSHOT_FILE = "cmbdevclaw-adoption-current"
const STAGED_BLOB_MAX_BYTES = 8 * 1024 * 1024
const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "vue", "svelte", "html", "css", "scss", "sass", "less",
  "py", "go", "rs", "java", "kt", "scala", "rb", "php", "c", "cc", "cpp", "h", "hpp", "cs",
  "swift", "m", "mm", "sh", "bash", "zsh", "sql", "lua", "r", "dart", "proto", "graphql",
  "tf", "xml"
  // NOTE: keep in sync with adoption-tracker.ts CODE_EXTENSIONS.
  // yaml/yml and .properties are intentionally excluded (config/serialization churn).
])
const EXCLUDED_PATH_SEGMENTS = new Set(["node_modules", "dist", "build", "out", ".next", "__pycache__", "target", ".venv", "venv", ".git", "coverage"])
const EXCLUDED_FILENAME_PATTERNS = [/package-lock\\.json$/i, /pnpm-lock\\.yaml$/i, /yarn\\.lock$/i, /\\.min\\.(js|css)$/i, /\\.map$/i]

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function runGit(args, options = {}) {
  return childProcess.execFileSync("git", args, {
    cwd: options.cwd || process.cwd(),
    encoding: options.encoding || "utf8",
    maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: options.stdio || ["ignore", "pipe", "ignore"]
  })
}

function getGitRoot() {
  return runGit(["rev-parse", "--show-toplevel"]).trim()
}

function getBranch(gitRoot) {
  try {
    const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: gitRoot }).trim()
    return branch && branch !== "HEAD" ? branch : ""
  } catch {
    return ""
  }
}

function getGitPath(gitRoot, name) {
  const raw = runGit(["rev-parse", "--git-path", name], { cwd: gitRoot }).trim()
  return path.isAbsolute(raw) || /^[A-Za-z]:[\\\\/]/.test(raw) ? raw : path.resolve(gitRoot, raw)
}

// The repository's shared .git directory. For a linked worktree this points at
// the MAIN checkout's .git, which survives \`git worktree remove\` — it is the
// only handle the consumer has left once this worktree is deleted.
function getGitCommonDir(gitRoot) {
  try {
    const raw = runGit(["rev-parse", "--git-common-dir"], { cwd: gitRoot }).trim()
    if (!raw) return ""
    return path.isAbsolute(raw) || /^[A-Za-z]:[\\\\/]/.test(raw) ? raw : path.resolve(gitRoot, raw)
  } catch {
    return ""
  }
}

function getRemoteUrl(gitRoot) {
  try {
    return runGit(["remote", "get-url", "origin"], { cwd: gitRoot }).trim()
  } catch {
    return ""
  }
}

// Committer date AND line counts in ONE call. This runs inside post-commit, so
// the user is waiting on it — \`--format=%ct\` prints the timestamp on the first
// line and the numstat rows follow, which saves a whole git spawn (~9ms) over
// asking separately. Line counts cover the WHOLE commit, not just the code
// files we snapshot, because they feed the event's filesChanged/insertions/
// deletions and must match what \`git show --numstat\` reports.
function getCommitMeta(gitRoot, sha) {
  try {
    const output = runGit(["show", "--format=%ct", "--numstat", sha], { cwd: gitRoot })
    const lines = output.split("\\n")
    const seconds = Number((lines[0] || "").trim())
    let fileCount = 0
    let additions = 0
    let deletions = 0
    for (const line of lines) {
      // The timestamp and the blank separator have fewer than 3 fields, so the
      // same guard that skips malformed rows skips them too.
      const parts = line.trim().split("\\t")
      if (parts.length < 3) continue
      fileCount += 1
      const added = Number.parseInt(parts[0], 10)
      const deleted = Number.parseInt(parts[1], 10)
      if (Number.isFinite(added)) additions += added
      if (Number.isFinite(deleted)) deletions += deleted
    }
    return {
      commitTimeMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined,
      filesChanged: fileCount,
      insertions: additions,
      deletions: deletions
    }
  } catch {
    return undefined
  }
}

function repoKey(gitRoot) {
  return crypto.createHash("sha1").update(gitRoot.trim().replace(/\\\\/g, "/").toLowerCase()).digest("hex")
}

function isCodeFile(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase()
  if (!CODE_EXTENSIONS.has(ext)) return false
  const normalized = filePath.replace(/\\\\/g, "/").toLowerCase()
  const segments = normalized.split("/").filter(Boolean)
  for (const segment of segments) {
    if (EXCLUDED_PATH_SEGMENTS.has(segment)) return false
  }
  for (const pattern of EXCLUDED_FILENAME_PATTERNS) {
    if (pattern.test(normalized)) return false
  }
  return true
}

function parseNameStatusZ(buffer) {
  const tokens = buffer.toString("utf8").split("\\0").filter(Boolean)
  const entries = []
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i]
    if (!status || !/^[ACDMRTU]/.test(status)) {
      i += 1
      continue
    }
    const isRenameOrCopy = status.startsWith("R") || status.startsWith("C")
    const relPath = isRenameOrCopy ? tokens[i + 2] : tokens[i + 1]
    i += isRenameOrCopy ? 3 : 2
    if (relPath) entries.push({ status, relPath })
  }
  return entries
}

function capturePreCommit() {
  const gitRoot = getGitRoot()
  const key = repoKey(gitRoot)
  const snapshotId = Date.now() + "-" + process.pid + "-" + crypto.randomBytes(4).toString("hex")
  const pendingDir = path.join(EVENTS_DIR, key, "pending", snapshotId)
  const filesDir = path.join(pendingDir, "files")
  ensureDir(filesDir)

  const raw = runGit(["-c", "core.quotepath=false", "diff", "--cached", "--name-status", "-z"], {
    cwd: gitRoot,
    encoding: "buffer",
    maxBuffer: 4 * 1024 * 1024
  })

  const files = []
  let blobIndex = 0
  for (const entry of parseNameStatusZ(raw)) {
    const absPath = path.resolve(gitRoot, entry.relPath)
    if (!isCodeFile(absPath)) continue
    if (entry.status === "D") {
      files.push({ absPath, relPath: entry.relPath, status: entry.status, deleted: true })
      continue
    }
    let stagedContent
    try {
      stagedContent = runGit(["show", ":" + entry.relPath], {
        cwd: gitRoot,
        encoding: "buffer",
        maxBuffer: STAGED_BLOB_MAX_BYTES
      })
    } catch { continue } // Existing capture policy excludes oversized/unreadable git objects.
    if (frozenEvents() && fs.statfsSync) {
      const volume = fs.statfsSync(filesDir)
      if (volume.bavail * volume.bsize < stagedContent.length + 32 * 1024 * 1024) throw new Error("Git ingress volume is full")
    }
    const blobFile = String(blobIndex).padStart(4, "0") + ".blob"
    blobIndex += 1
    fs.writeFileSync(path.join(filesDir, blobFile), stagedContent)
    files.push({
      absPath,
      relPath: entry.relPath,
      status: entry.status,
      deleted: false,
      blobFile: "files/" + blobFile
    })
  }

  const meta = {
    schemaVersion: 2,
    snapshotId,
    gitRoot,
    gitCommonDir: getGitCommonDir(gitRoot),
    branch: getBranch(gitRoot),
    createdAt: new Date().toISOString(),
    files
  }
  fs.writeFileSync(path.join(pendingDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8")
  fs.writeFileSync(getGitPath(gitRoot, CURRENT_SNAPSHOT_FILE), snapshotId, "utf8")
}

function promotePostCommit() {
  const gitRoot = getGitRoot()
  const key = repoKey(gitRoot)
  const currentPath = getGitPath(gitRoot, CURRENT_SNAPSHOT_FILE)
  if (!fs.existsSync(currentPath)) return
  const snapshotId = fs.readFileSync(currentPath, "utf8").trim()
  if (!/^\\d+-\\d+-[a-f\\d]{8}$/.test(snapshotId)) return

  const pendingDir = path.join(EVENTS_DIR, key, "pending", snapshotId)
  const readyDir = path.join(EVENTS_DIR, key, "ready", snapshotId)
  const metaPath = path.join(pendingDir, "meta.json")
  const frozen = frozenEvents()
  if (!fs.existsSync(metaPath) && frozen) {
    const original = path.join(frozen, key, "pending", snapshotId)
    if (fs.existsSync(path.join(original, "meta.json"))) {
      fs.mkdirSync(path.dirname(pendingDir), {recursive:true})
      fs.cpSync(original, pendingDir, {recursive:true, force:false, errorOnExist:true})
    }
  }
  if (!fs.existsSync(metaPath)) {
    if (frozen) throw new Error("Missing pending snapshot during migration")
    fs.rmSync(currentPath, { force: true })
    return
  }

  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"))
  meta.commitSha = runGit(["rev-parse", "HEAD"], { cwd: gitRoot }).trim()
  meta.branch = meta.branch || getBranch(gitRoot)
  meta.committedAt = new Date().toISOString()
  // Everything below is captured HERE, while the working tree still exists,
  // precisely so the consumer never has to come back to it. Three extra
  // plumbing calls next to the rev-parse we already run.
  meta.gitCommonDir = meta.gitCommonDir || getGitCommonDir(gitRoot)
  meta.remoteUrl = getRemoteUrl(gitRoot)
  const commitMeta = getCommitMeta(gitRoot, meta.commitSha)
  if (commitMeta) {
    if (commitMeta.commitTimeMs !== undefined) meta.commitTimeMs = commitMeta.commitTimeMs
    meta.filesChanged = commitMeta.filesChanged
    meta.insertions = commitMeta.insertions
    meta.deletions = commitMeta.deletions
  }
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8")
  ensureDir(path.dirname(readyDir))
  fs.renameSync(pendingDir, readyDir)
  fs.rmSync(currentPath, { force: true })
}

function recordPrePush(argv) {
  const gitRoot = getGitRoot()
  const key = repoKey(gitRoot)
  const id = Date.now() + "-" + process.pid + "-" + crypto.randomBytes(4).toString("hex")
  const remoteName = argv[0] || ""
  const remoteUrl = argv[1] || ""
  const input = fs.readFileSync(0, "utf8")
  const records = input
    .split(/\\r?\\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/\\s+/)
      return {
        localRef: parts[0] || "",
        localSha: parts[1] || "",
        remoteRef: parts[2] || "",
        remoteSha: parts[3] || ""
      }
    })
    .filter((record) => /^[0-9a-f]{40}$/i.test(record.localSha || "") && !/^0{40}$/.test(record.localSha || ""))

  if (records.length === 0) return
  const dir = path.join(EVENTS_DIR, key, "push-intents")
  ensureDir(dir)
  fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify({
    schemaVersion: 1,
    id,
    gitRoot,
    remoteName,
    remoteUrl,
    createdAt: new Date().toISOString(),
    attempts: 0,
    records
  }, null, 2), "utf8")
}

async function main() {
  let release
  try {
    release = await admitWriter()
    if (!release) return
    const command = process.argv[2]
    if (command === "pre-commit") capturePreCommit()
    else if (command === "post-commit") promotePostCommit()
    else if (command === "pre-push") recordPrePush(process.argv.slice(3))
  } catch {
    markCaptureError()
  } finally { if (release) release() }
}

main()
`
}
