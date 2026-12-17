import { app } from "electron"
import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, createReadStream, existsSync } from "node:fs"
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from "node:fs/promises"
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { open as openZip, type Entry, type ZipFile } from "yauzl"
import macosCompatibility from "../../../scripts/macos-compatibility.cjs"
import { getUpdatesDir } from "./downloader"
import { updaterLog } from "./logger"

const execFileAsync = promisify(execFile)
let installationStarted = false

interface MacUpdateState {
  appPath: string
  backupPath: string
  fromVersion: string
  toVersion: string
  status: "pending" | "booting" | "ready" | "rollback"
  backupCdHash?: string
}

export function getMacAppBundlePath(resourcesPath = process.resourcesPath): string {
  const contents = dirname(resolve(resourcesPath))
  const bundle = dirname(contents)
  if (basename(contents) !== "Contents" || !bundle.endsWith(".app")) {
    throw new Error("请从已安装的 macOS 应用中执行更新")
  }
  return bundle
}

function statePath(): string {
  return join(getUpdatesDir(), "macos-app-update.json")
}

function canonicalArchivePath(value: string): string {
  return value.normalize("NFD").toLowerCase()
}

function openArchive(filePath: string): Promise<ZipFile> {
  return new Promise((resolveZip, reject) => {
    openZip(filePath, { lazyEntries: true, decodeStrings: true }, (error, zip) => {
      if (error) reject(error)
      else if (zip) resolveZip(zip)
      else reject(new Error("无法读取 macOS 更新 ZIP"))
    })
  })
}

function symlinkTarget(zip: ZipFile, entry: Entry): Promise<string> {
  if (entry.uncompressedSize > 4096) throw new Error("更新包中的符号链接过长")
  return new Promise((resolveTarget, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error) return reject(error)
      if (!stream) return reject(new Error("无法读取更新包符号链接"))
      const chunks: Buffer[] = []
      stream.on("data", (chunk: Buffer) => chunks.push(chunk))
      stream.on("error", reject)
      stream.on("end", () => resolveTarget(Buffer.concat(chunks).toString("utf8")))
    })
  })
}

/** Validate all paths and links before ditto writes anything to disk. */
export async function validateMacUpdateArchive(filePath: string): Promise<string> {
  const zip = await openArchive(filePath)
  const entries = new Map<string, string>()
  const links = new Map<string, string>()
  let bundleName = ""
  try {
    await new Promise<void>((resolveEntries, reject) => {
      zip.on("error", reject)
      zip.on("end", resolveEntries)
      zip.on("entry", (entry: Entry) => {
        void (async () => {
          const name = entry.fileName.replace(/\/$/, "")
          const parts = name.split("/")
          if (
            !name ||
            name.includes("\\") ||
            name.includes("\0") ||
            /^[A-Za-z]:/.test(name) ||
            parts.some((part) => !part || part === "." || part === "..")
          ) {
            throw new Error(`更新包路径无效: ${entry.fileName}`)
          }
          const key = canonicalArchivePath(name)
          if (entries.has(key)) throw new Error(`更新包包含重复路径: ${name}`)
          entries.set(key, name)
          const mode = (entry.externalFileAttributes >>> 16) & 0o170000
          if (![0, 0o040000, 0o100000, 0o120000].includes(mode)) {
            throw new Error(`更新包包含不支持的文件类型: ${name}`)
          }
          if (parts[0] === "__MACOSX") {
            if (mode === 0o120000) throw new Error("更新包资源元数据包含符号链接")
            return
          }
          if (!parts[0].endsWith(".app")) throw new Error("更新包必须只包含一个 .app")
          if (bundleName && bundleName !== parts[0]) throw new Error("更新包包含多个应用")
          bundleName = parts[0]
          if (mode === 0o120000) {
            const target = await symlinkTarget(zip, entry)
            const destination = posix.normalize(posix.join(posix.dirname(name), target))
            if (
              !target ||
              target.includes("\0") ||
              target.includes("\\") ||
              posix.isAbsolute(target) ||
              !destination.startsWith(`${bundleName}/`)
            ) {
              throw new Error(`更新包符号链接越界: ${name}`)
            }
            links.set(key, canonicalArchivePath(target))
          }
        })().then(() => zip.readEntry(), reject)
      })
      zip.readEntry()
    })
    if (!bundleName) throw new Error("更新包中未找到 .app")
    for (const name of links.keys()) {
      const pending = name.split("/")
      const traversed: string[] = []
      let expansions = 0
      while (pending.length > 0) {
        const part = pending.shift()!
        if (part === "." || !part) continue
        if (part === "..") {
          if (traversed.length <= 1) throw new Error(`更新包符号链接越界: ${name}`)
          traversed.pop()
          continue
        }
        traversed.push(part)
        const target = links.get(traversed.join("/"))
        if (target !== undefined) {
          if (++expansions > 40) throw new Error(`更新包符号链接循环: ${name}`)
          traversed.pop()
          pending.unshift(...target.split("/"))
        }
      }
    }
    for (const name of entries.values()) {
      const metadata = name.startsWith("__MACOSX/")
      const actualPath = metadata
        ? name.slice("__MACOSX/".length).replace(/(^|\/)\._([^/]+)$/, "$1$2")
        : name
      let parent = metadata
        ? canonicalArchivePath(actualPath)
        : posix.dirname(canonicalArchivePath(name))
      while (parent !== ".") {
        if (links.has(parent)) throw new Error(`更新包通过符号链接写入文件: ${name}`)
        parent = posix.dirname(parent)
      }
    }
    return bundleName
  } finally {
    zip.close()
  }
}

async function checkExtractedLinks(bundle: string): Promise<void> {
  const root = await realpath(bundle)
  const pending = [bundle]
  while (pending.length > 0) {
    const directory = pending.pop()!
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        const target = await realpath(entryPath)
        const fromRoot = relative(root, target)
        if (isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(`..${sep}`)) {
          throw new Error(`应用包含越界符号链接: ${entryPath}`)
        }
      } else if (entry.isDirectory()) {
        pending.push(entryPath)
      }
    }
  }
}

async function command(file: string, args: string[], timeout = 60_000): Promise<string> {
  const result = await execFileAsync(file, args, { timeout, maxBuffer: 4 * 1024 * 1024 })
  return result.stdout.trim()
}

async function signature(bundle: string): Promise<{ details: string; requirement: string }> {
  await command("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle])
  const result = await execFileAsync("/usr/bin/codesign", ["-d", "-r-", "--verbose=4", bundle], {
    timeout: 60_000
  })
  const details = `${result.stdout}\n${result.stderr}`
  return { details, requirement: details.match(/^designated => (.+)$/m)?.[1] ?? "" }
}

export function macUpdateSignatureRequirement(
  installed: { details: string; requirement: string },
  candidateDetails: string,
  recordedBackupCdHash?: string
): string | null {
  const candidateCdHash = candidateDetails.match(/^CDHash=([a-f0-9]+)$/m)?.[1]
  if (
    /^Signature=adhoc$/m.test(installed.details) ||
    (recordedBackupCdHash && candidateCdHash === recordedBackupCdHash)
  ) {
    return null
  }
  if (/^Signature=adhoc$/m.test(candidateDetails) || !installed.requirement) {
    throw new Error("更新包签名身份不匹配")
  }
  return installed.requirement
}

async function validateBundle(
  candidate: string,
  installed: string,
  version?: string,
  recordedBackupCdHash?: string
): Promise<{ backupCdHash: string; candidateVersion: string }> {
  await checkExtractedLinks(candidate)
  const info = macosCompatibility.readInfoPlist(join(candidate, "Contents/Info.plist"))
  const installedInfo = macosCompatibility.readInfoPlist(join(installed, "Contents/Info.plist"))
  const {
    CFBundleIdentifier: candidateId,
    CFBundleExecutable: executable,
    CFBundleShortVersionString: candidateVersion
  } = info
  if (
    typeof candidateId !== "string" ||
    !candidateId ||
    candidateId !== installedInfo.CFBundleIdentifier
  ) {
    throw new Error("更新包应用标识不匹配")
  }
  if (
    typeof candidateVersion !== "string" ||
    !candidateVersion ||
    (version && candidateVersion !== version)
  ) {
    throw new Error("更新包版本与更新清单不匹配")
  }
  if (
    typeof executable !== "string" ||
    !executable ||
    executable !== basename(executable) ||
    executable === "." ||
    executable === ".."
  ) {
    throw new Error("更新包启动文件无效")
  }
  const executablePath = join(candidate, "Contents/MacOS", executable)
  await access(executablePath, constants.X_OK)
  const slice = macosCompatibility
    .readMachOSlices(executablePath)
    .find(({ arch }) => arch === process.arch)
  if (!slice) throw new Error("更新包不支持当前 Mac 架构")
  if (!slice.minOS) throw new Error("无法确认更新包支持的最低 macOS 版本")
  let minimum = slice.minOS
  for (const { version } of macosCompatibility.getPlistMinimums(info, process.arch)) {
    if (macosCompatibility.compareMacVersions(version, minimum) > 0) minimum = version
  }
  const runningVersion = process.getSystemVersion()
  if (macosCompatibility.compareMacVersions(minimum, runningVersion) > 0) {
    throw new Error(`更新包需要 macOS ${minimum} 或更高版本，当前为 ${runningVersion}`)
  }
  const [currentSignature, nextSignature] = await Promise.all([
    signature(installed),
    signature(candidate)
  ])
  const nextAdhoc = /^Signature=adhoc$/m.test(nextSignature.details)
  if (!nextAdhoc) {
    const assessment = await execFileAsync(
      "/usr/sbin/spctl",
      ["--assess", "--type", "execute", "--verbose=4", candidate],
      {
        timeout: 60_000,
        env: { ...process.env, LC_ALL: "C" }
      }
    )
    const details = `${assessment.stdout}\n${assessment.stderr}`
    if (!details.split(/\r?\n/).includes("source=Notarized Developer ID")) {
      throw new Error("无法确认 macOS 更新包已通过 Apple 公证")
    }
  }
  // An ad-hoc UAT install may move to a notarized Developer ID release. Once signed,
  // the installed designated requirement pins every subsequent update to its publisher.
  const requirement = macUpdateSignatureRequirement(
    currentSignature,
    nextSignature.details,
    recordedBackupCdHash
  )
  if (requirement) {
    await command("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      `-R=${requirement}`,
      candidate
    ])
  }
  const backupCdHash = currentSignature.details.match(/^CDHash=([a-f0-9]+)$/m)?.[1]
  if (!backupCdHash) throw new Error("无法确认当前应用的签名摘要")
  return { backupCdHash, candidateVersion }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function generateMacAppSwapScript(options: {
  appPath: string
  candidatePath: string
  backupPath: string
  workPath: string
  markerPath: string
  state: MacUpdateState
  parentPid: number
  rollback?: boolean
}): string {
  const { appPath, candidatePath, backupPath, workPath, markerPath, state, parentPid, rollback } =
    options
  return `#!/bin/bash
set -euo pipefail
umask 077
APP=${shellQuote(appPath)}
CANDIDATE=${shellQuote(candidatePath)}
RECOVERED_CANDIDATE=${shellQuote(rollback ? candidatePath : join(workPath, "failed.app"))}
BACKUP=${shellQuote(backupPath)}
WORK=${shellQuote(workPath)}
MARKER=${shellQuote(markerPath)}
PARENT_PID=${parentPid}
OLD_MOVED=0
NEW_MOVED=0
BACKUP_SAVED=0
MARKER_SAVED=0
MARKER_CHANGED=0
COMPLETED=0
finish() {
  status=$?
  set +e
  trap - EXIT
  if [[ "$COMPLETED" != 1 ]]; then
    if [[ "$OLD_MOVED" == 1 ]]; then
      if [[ "$NEW_MOVED" == 1 && -d "$APP" ]]; then
        if [[ -e "$RECOVERED_CANDIDATE" ]] || ! /bin/mv "$APP" "$RECOVERED_CANDIDATE"; then
          echo "Candidate recovery retained at $APP and $WORK"; exit 1
        fi
      fi
      if [[ ! -e "$APP" && -d "$BACKUP" ]]; then
        if ! /bin/mv "$BACKUP" "$APP"; then echo "Recovery retained at $BACKUP and $WORK"; exit 1; fi
      fi
    fi
    /bin/rm -f "$MARKER.tmp"
    if [[ "$MARKER_CHANGED" == 1 ]]; then
      /bin/rm -f "$MARKER"
      if [[ "$MARKER_SAVED" == 1 ]]; then /bin/cp "$WORK/prior-marker.json" "$MARKER"; fi
    fi
    if [[ "$BACKUP_SAVED" == 1 && ! -e "$BACKUP" ]]; then
      if ! /bin/mv "$WORK/prior-backup.app" "$BACKUP"; then
        echo "Previous backup retained at $WORK"; exit 1
      fi
    fi
    if [[ -d "$APP" ]]; then /usr/bin/open -n "$APP" || true; fi
  fi
  /bin/rm -rf "$WORK"
  exit "$status"
}
trap finish EXIT
for ((attempt=0; attempt<60; attempt++)); do
  if ! kill -0 "$PARENT_PID" 2>/dev/null; then break; fi
  /bin/sleep 1
done
if kill -0 "$PARENT_PID" 2>/dev/null; then echo "Application did not exit"; exit 1; fi
if [[ ! -d "$APP" || -L "$APP" || ! -d "$CANDIDATE" || -L "$CANDIDATE" ]]; then
  echo "Application bundle missing or replaced"; exit 1
fi
/usr/bin/codesign --verify --deep --strict "$CANDIDATE"
if [[ -f "$MARKER" ]]; then /bin/cp "$MARKER" "$WORK/prior-marker.json"; MARKER_SAVED=1; fi
${rollback ? "" : 'if [[ -e "$BACKUP" ]]; then /bin/mv "$BACKUP" "$WORK/prior-backup.app"; BACKUP_SAVED=1; fi'}
/bin/mv "$APP" "$BACKUP"
OLD_MOVED=1
/bin/mv "$CANDIDATE" "$APP"
NEW_MOVED=1
MARKER_CHANGED=1
printf '%s' ${shellQuote(JSON.stringify({ ...state, status: rollback ? "rollback" : "pending" }))} > "$MARKER.tmp"
/bin/mv -f "$MARKER.tmp" "$MARKER"
/usr/bin/open -n "$APP"
COMPLETED=1
echo "Application bundle replaced and restart requested"
`
}

async function launchSwap(script: string, workPath: string): Promise<void> {
  const scriptPath = join(workPath, "apply-update.sh")
  await writeFile(scriptPath, script, { mode: 0o700 })
  const log = await open(join(getUpdatesDir(), "macos-app-update.log"), "a", 0o600)
  try {
    await new Promise<void>((resolveSpawn, reject) => {
      const child = spawn("/bin/bash", [scriptPath], {
        cwd: getUpdatesDir(),
        detached: true,
        stdio: ["ignore", log.fd, log.fd]
      })
      child.once("error", reject)
      child.once("spawn", () => {
        child.unref()
        resolveSpawn()
      })
    })
  } finally {
    await log.close()
  }
}

async function prepareLocation(): Promise<string> {
  const location = getMacAppBundlePath()
  const bundle = await realpath(location)
  if (bundle.includes("/AppTranslocation/") || (await lstat(location)).isSymbolicLink()) {
    throw new Error("请将应用移至应用程序文件夹后再更新")
  }
  try {
    await access(dirname(bundle), constants.W_OK)
  } catch {
    throw new Error("应用所在目录无法写入，请移至可写的应用程序文件夹后再更新")
  }
  return bundle
}

async function verifyArchiveHash(filePath: string, expectedSha256: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) throw new Error("macOS 更新包缺少有效的 SHA256")
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  if (hash.digest("hex") !== expectedSha256.toLowerCase()) throw new Error("macOS 更新包校验失败")
}

export async function installMacAppUpdate(
  filePath: string,
  toVersion: string,
  expectedSha256: string
): Promise<void> {
  if (installationStarted) throw new Error("macOS 更新正在安装")
  installationStarted = true
  let workPath = ""
  try {
    if (!filePath.toLowerCase().endsWith(".zip")) throw new Error("macOS 在线更新需要完整应用 ZIP")
    const appPath = await prepareLocation()
    const backupPath = `${appPath}.bak`
    workPath = await mkdtemp(join(dirname(appPath), ".cmbdevclaw-update-"))
    await chmod(workPath, 0o700)
    const archivePath = join(workPath, "update.zip")
    await copyFile(filePath, archivePath, constants.COPYFILE_EXCL)
    await verifyArchiveHash(archivePath, expectedSha256)
    const root = await validateMacUpdateArchive(archivePath)
    const extracted = join(workPath, "payload")
    await mkdir(extracted, { mode: 0o700 })
    await command("/usr/bin/ditto", ["-x", "-k", archivePath, extracted], 300_000)
    const candidatePath = join(extracted, root)
    const { backupCdHash } = await validateBundle(candidatePath, appPath, toVersion)
    const state: MacUpdateState = {
      appPath,
      backupPath,
      fromVersion: app.getVersion(),
      toVersion,
      status: "pending",
      backupCdHash
    }
    await launchSwap(
      generateMacAppSwapScript({
        appPath,
        candidatePath,
        backupPath,
        workPath,
        markerPath: statePath(),
        state,
        parentPid: process.pid
      }),
      workPath
    )
    updaterLog.log("[Updater] Prepared macOS full app update:", { appPath, toVersion })
    app.quit()
  } catch (error) {
    installationStarted = false
    if (workPath) await rm(workPath, { recursive: true, force: true })
    throw error
  }
}

export async function rollbackMacAppUpdate(): Promise<void> {
  if (installationStarted) throw new Error("macOS 更新正在安装")
  installationStarted = true
  let workPath = ""
  try {
    const appPath = await prepareLocation()
    const backupPath = `${appPath}.bak`
    if (!existsSync(backupPath)) throw new Error("没有可用的 macOS 完整应用备份")
    let recordedBackupCdHash: string | undefined
    try {
      const receipt = JSON.parse(await readFile(statePath(), "utf8")) as MacUpdateState
      if (receipt.appPath === appPath && receipt.backupPath === backupPath) {
        recordedBackupCdHash = receipt.backupCdHash
      }
    } catch {
      // Backups from a prior updater still use normal publisher signature validation.
    }
    const { candidateVersion: toVersion } = await validateBundle(
      backupPath,
      appPath,
      undefined,
      recordedBackupCdHash
    )
    workPath = await mkdtemp(join(dirname(appPath), ".cmbdevclaw-rollback-"))
    await chmod(workPath, 0o700)
    await launchSwap(
      generateMacAppSwapScript({
        appPath,
        candidatePath: backupPath,
        backupPath: join(workPath, "replaced.app"),
        workPath,
        markerPath: statePath(),
        state: {
          appPath,
          backupPath,
          fromVersion: app.getVersion(),
          toVersion,
          status: "rollback"
        },
        parentPid: process.pid,
        rollback: true
      }),
      workPath
    )
    app.quit()
  } catch (error) {
    installationStarted = false
    if (workPath) await rm(workPath, { recursive: true, force: true })
    throw error
  }
}

export async function checkMacAppUpdateStartup(): Promise<{
  updatedFrom?: string
  updatedTo?: string
  updateType?: string
}> {
  try {
    const state = JSON.parse(await readFile(statePath(), "utf8")) as MacUpdateState
    const appPath = await realpath(getMacAppBundlePath())
    if (state.appPath !== appPath || state.backupPath !== `${appPath}.bak`) return {}
    if (state.status === "ready") return {}
    if (state.toVersion !== app.getVersion()) {
      if (
        (state.status === "pending" || state.status === "booting") &&
        existsSync(state.backupPath)
      ) {
        await rollbackMacAppUpdate()
      }
      return {}
    }
    if (state.status === "booting") {
      await rollbackMacAppUpdate()
      return {}
    }
    if (state.status === "rollback") {
      await rm(statePath(), { force: true })
    } else {
      await writeFile(`${statePath()}.tmp`, JSON.stringify({ ...state, status: "booting" }), {
        mode: 0o600
      })
      await rename(`${statePath()}.tmp`, statePath())
    }
    return { updatedFrom: state.fromVersion, updatedTo: state.toVersion, updateType: "full" }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      updaterLog.warn("[Updater] macOS update startup check failed:", error)
    }
    return {}
  }
}

export async function markMacAppUpdateReady(): Promise<void> {
  try {
    const state = JSON.parse(await readFile(statePath(), "utf8")) as MacUpdateState
    if (
      state.appPath === (await realpath(getMacAppBundlePath())) &&
      state.toVersion === app.getVersion() &&
      state.status === "booting"
    ) {
      await writeFile(`${statePath()}.tmp`, JSON.stringify({ ...state, status: "ready" }), {
        mode: 0o600
      })
      await rename(`${statePath()}.tmp`, statePath())
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      updaterLog.warn("[Updater] macOS readiness check failed:", error)
    }
  }
}

export function hasMacAppBackup(): boolean {
  try {
    return existsSync(`${getMacAppBundlePath()}.bak`)
  } catch {
    return false
  }
}
