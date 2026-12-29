/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("fs")
const path = require("path")
const { pipeline } = require("node:stream/promises")
const { createGunzip } = require("node:zlib")
const { verifyDesignCanvasResources } = require("./design-canvas-manifest.cjs")
const { assertCanvasPluginWorkerUnpacked } = require("./design-canvas-package.cjs")
const { verifyMacBundle, macPtyDirectories } = require("./verify-macos-bundle.cjs")

module.exports = async function (context) {
  const platform = context?.electronPlatformName || process.platform
  const appOutDir = context?.appOutDir || process.env.APP_OUT_DIR
  const productName = context?.packager?.appInfo?.productFilename || "CMBDevClaw"
  if (appOutDir && ["win32", "darwin", "linux"].includes(platform)) {
    const resourcesDir =
      platform === "darwin"
        ? path.join(appOutDir, `${productName}.app`, "Contents", "Resources")
        : path.join(appOutDir, "resources")
    verifyDesignCanvasResources(resourcesDir)
    assertCanvasPluginWorkerUnpacked(resourcesDir)
    require("./after-sign.js").checkRuntime(context, true)
  }
  if (context?.electronPlatformName === "win32") {
    const { Arch } = require("builder-util")
    const { installTaskCommitGit } = await import("./prepare-task-commit-git.mjs")
    const resources = path.join(context.appOutDir, "resources")
    // Use the tracked archive, never the developer's extracted copy. Ship only
    // the executable so first launch needs no write access to the install dir.
    const archive = path.join(context.packager.projectDir, "resources/bin/win32/codex.exe.gz")
    const exe = path.join(resources, "bin/win32/codex.exe")
    const output = await fs.promises.open(exe, "wx")
    try {
      await pipeline(fs.createReadStream(archive), createGunzip(), output.createWriteStream())
    } catch (error) {
      await output.close()
      await fs.promises.unlink(exe)
      throw error
    }
    await installTaskCommitGit(resources, Arch[context.arch])
    return
  }
  if (context?.electronPlatformName === "darwin") {
    const { Arch } = require("electron-builder")
    const arch = Arch[context.arch]
    const productName = context.packager.appInfo.productFilename
    const appPath = path.join(context.appOutDir, `${productName}.app`)
    const resources = path.join(appPath, "Contents", "Resources")
    const ptyRoot = path.join(resources, "app.asar.unpacked", "node_modules", "node-pty")
    // Match node-pty's native module lookup order. The helper must be next to
    // the module actually loaded, rather than merely existing elsewhere.
    const nativeDirectories = macPtyDirectories(resources, arch)
    const selected = nativeDirectories.find((directory) =>
      fs.existsSync(path.join(directory, "pty.node"))
    )
    if (!selected || !fs.existsSync(path.join(selected, "spawn-helper"))) {
      throw new Error(
        `after-pack: macOS spawn-helper missing beside active pty.node in ${ptyRoot} (${arch})`
      )
    }
    // The npm prebuild's helper is not executable. Repair before signing;
    // changing the bundle after signing would invalidate the signature.
    for (const directory of nativeDirectories) {
      const helper = path.join(directory, "spawn-helper")
      if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755)
    }
    fs.chmodSync(path.join(resources, "bin", "darwin", "rg"), 0o755)
    verifyMacBundle(appPath)
    return
  }
  try {
    const isLinux =
      (context?.electronPlatformName || process.platform) === "linux" ||
      process.env.FORCE_AFTER_PACK_LINUX === "1"
    if (!isLinux) {
      console.log(
        `after-pack: not running because platform is ${process.platform} (only runs on 'linux')`
      )
      return
    }

    const appOutDir = context && context.appOutDir ? context.appOutDir : process.env.APP_OUT_DIR
    if (!appOutDir) {
      console.log("after-pack: no appOutDir provided, skipping")
      return
    }

    const productName =
      (context &&
        context.packager &&
        context.packager.appInfo &&
        context.packager.appInfo.productFilename) ||
      "CMBDevClaw"
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../package.json"), "utf-8")
    )
    const packageName = packageJson.name
    const launcherPath = path.join(appOutDir, productName)
    const packageBinPath = path.join(appOutDir, packageName)
    const legacyBinPath = path.join(appOutDir, `${productName}.bin`)
    const isElfBinary = (filePath) => {
      try {
        const fd = fs.openSync(filePath, "r")
        try {
          const magic = Buffer.alloc(4)
          const bytesRead = fs.readSync(fd, magic, 0, 4, 0)
          return (
            bytesRead === 4 &&
            magic[0] === 0x7f &&
            magic[1] === 0x45 &&
            magic[2] === 0x4c &&
            magic[3] === 0x46
          )
        } finally {
          fs.closeSync(fd)
        }
      } catch {
        return false
      }
    }

    // 1. 删除 chrome-sandbox，避免 SUID 权限报错
    const sandboxPath = path.join(appOutDir, "chrome-sandbox")
    if (fs.existsSync(sandboxPath)) {
      fs.rmSync(sandboxPath)
      console.log("after-pack: removed chrome-sandbox from", sandboxPath)
    }

    // 2. 确保真正的二进制是 package.json name（cmbdevclaw），让进程名和更新脚本一致
    if (!fs.existsSync(packageBinPath)) {
      if (fs.existsSync(legacyBinPath) && isElfBinary(legacyBinPath)) {
        fs.renameSync(legacyBinPath, packageBinPath)
        console.log(`after-pack: renamed ${productName}.bin -> ${packageName}`)
      } else if (fs.existsSync(launcherPath) && isElfBinary(launcherPath)) {
        fs.renameSync(launcherPath, packageBinPath)
        console.log(`after-pack: renamed ${productName} -> ${packageName}`)
      } else {
        console.log(
          "after-pack: no ELF binary found to rename; leaving existing launcher untouched"
        )
      }
    }
    if (fs.existsSync(packageBinPath)) {
      fs.chmodSync(packageBinPath, 0o755)
    }

    // Match the Linux desktop entry and updater on hosts without Chromium sandbox support.
    const wrapperContent = `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"
for bin in "${packageName}" "${productName}.bin"; do
  if [ -x "./$bin" ]; then
    exec "./$bin" --no-sandbox "$@"
  fi
done
echo "${productName} launcher could not find an executable binary." >&2
exit 1
`
    fs.writeFileSync(launcherPath, wrapperContent, { mode: 0o755 })
    fs.chmodSync(launcherPath, 0o755)
    console.log(`after-pack: created Linux launcher as ${productName}`)
  } catch (e) {
    console.warn("after-pack: unexpected error", e && e.stack)
  }
}
