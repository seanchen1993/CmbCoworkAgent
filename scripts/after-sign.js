/* eslint-disable @typescript-eslint/no-require-imports */
const path = require("path")
function checkRuntime(context, allowCopy) {
  const platform = context?.electronPlatformName || process.platform
  const appOutDir = context?.appOutDir || process.env.APP_OUT_DIR
  const productName = context?.packager?.appInfo?.productFilename || "CMBDevClaw"
  if (appOutDir && ["win32", "darwin", "linux"].includes(platform)) {
    const resourcesDir =
      platform === "darwin"
        ? path.join(appOutDir, `${productName}.app`, "Contents", "Resources")
        : path.join(appOutDir, "resources")
    const arch =
      typeof context?.arch === "number" ? require("builder-util").Arch[context.arch] : context?.arch
    const release = require("./file-runtime.cjs").verifyRuntime(
      path.resolve(context?.packager?.projectDir || process.cwd(), "resources/file-runtime"),
      path.join(resourcesDir, "file-runtime"),
      platform + "-" + (arch || process.arch),
      require("./file-runtime.cjs").runtimeRequired(),
      allowCopy
    )
    if (release) {
      const sandbox = platform === "win32"
        ? JSON.parse(require("node:fs").readFileSync(path.join(resourcesDir, "file-runtime/manifest.json")))
            .files["file-sandbox/sandbox.exe"]
        : undefined
      verifyApplication(path.join(resourcesDir, "app.asar"), release.fileRuntimeSha256, sandbox, platform)
      console.log(JSON.stringify(release))
    }
  }
}
module.exports = async (context) => checkRuntime(context, false)
module.exports.checkRuntime = checkRuntime

// The stage and public key can change between Vite compilation and electron-builder.
function verifyApplication(file, digest, sandbox, platform = process.platform) {
  const asar = require("@electron/asar")
  const key = require("./file-runtime.cjs").publicKey().split("\n")[1]
  let hasKey = false,
    hasDigest = false,
    hasSandbox = !sandbox
  // A negative-only platform matcher can silently include the entire checkout.
  const entries = asar.listPackage(file).map(name => name.replaceAll("\\", "/").replace(/^\//, ""))
  if (platform === "win32" || platform === "linux") {
    const unexpected = entries.find(name => !/^(?:package\.json$|(?:out|node_modules)(?:\/|$))/.test(name))
    if (unexpected) throw new Error(`Unexpected app.asar entry: ${unexpected}`)
  }
  for (const entry of entries) {
    if (!entry.startsWith("out/main/") || !entry.endsWith(".js")) continue
    const bytes = asar.extractFile(file, path.normalize(entry))
    hasKey ||= bytes.includes(key)
    hasDigest ||= bytes.includes(digest)
    hasSandbox ||= bytes.includes(sandbox)
    if (hasDigest && hasKey && hasSandbox) return
  }
  throw new Error("Rebuild app.asar with the signed runtime and matching public key")
}
module.exports.verifyApplication = verifyApplication
