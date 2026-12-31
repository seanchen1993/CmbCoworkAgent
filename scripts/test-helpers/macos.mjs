import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import compatibility from "../macos-compatibility.cjs"

export function makeMachO({
  version = "12.0",
  arch = "arm64",
  legacy = false,
  dylibs = [],
  rpaths = []
} = {}) {
  const [major, minor = 0, patch = 0] = version.split(".").map(Number)
  const versionCommand = Buffer.alloc(legacy ? 16 : 24)
  versionCommand.writeUInt32LE(legacy ? 0x24 : 0x32, 0)
  versionCommand.writeUInt32LE(versionCommand.length, 4)
  if (!legacy) versionCommand.writeUInt32LE(1, 8) // PLATFORM_MACOS
  versionCommand.writeUInt32LE((major << 16) | (minor << 8) | patch, legacy ? 8 : 12)

  const pathCommand = (code, fixedSize, name) => {
    const length = Math.ceil((fixedSize + Buffer.byteLength(name) + 1) / 8) * 8
    const command = Buffer.alloc(length)
    command.writeUInt32LE(code, 0)
    command.writeUInt32LE(length, 4)
    command.writeUInt32LE(fixedSize, 8)
    command.write(name, fixedSize)
    return command
  }
  const commands = [
    versionCommand,
    ...dylibs.map((name) => pathCommand(0x0c, 24, name)),
    ...rpaths.map((name) => pathCommand(0x8000001c, 12, name))
  ]
  const header = Buffer.alloc(32)
  header.writeUInt32LE(0xfeedfacf, 0)
  header.writeUInt32LE(arch === "x64" ? 0x01000007 : 0x0100000c, 4)
  header.writeUInt32LE(arch === "x64" ? 3 : 0, 8)
  header.writeUInt32LE(2, 12) // MH_EXECUTE
  header.writeUInt32LE(commands.length, 16)
  header.writeUInt32LE(
    commands.reduce((size, command) => size + command.length, 0),
    20
  )
  return Buffer.concat([header, ...commands])
}

export function putMacFile(path, contents = makeMachO(), mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents, { mode })
  return path
}

export function writeBundleRuntime(app) {
  const contents = join(app, "Contents")
  const frameworks = join(contents, "Frameworks")
  putMacFile(join(frameworks, "Electron Framework.framework/Versions/A/Electron Framework"))
  for (const suffix of ["", " (GPU)", " (Plugin)", " (Renderer)"]) {
    const name = `CMBDevClaw Helper${suffix}`
    putMacFile(join(frameworks, `${name}.app`, "Contents/MacOS", name))
  }
  const imageModules = join(contents, "Resources/app.asar.unpacked/node_modules/@img")
  putMacFile(join(imageModules, "sharp-darwin-arm64/lib/sharp-darwin-arm64.node"))
  putMacFile(join(imageModules, "sharp-libvips-darwin-arm64/lib/libvips-cpp.8.17.3.dylib"))
}

export function writeBundlePlist(t, app, info = {}) {
  const path = join(app, "Contents/Info.plist")
  const bundleInfo = {
    CFBundleIdentifier: "com.cmbdevclaw.com",
    CFBundleExecutable: "CMBDevClaw",
    LSMinimumSystemVersion: "12.0",
    ...info
  }
  const xmlValue = (value) =>
    typeof value === "string"
      ? `<string>${value}</string>`
      : `<dict>${Object.entries(value)
          .map(([key, entry]) => `<key>${key}</key>${xmlValue(entry)}`)
          .join("")}</dict>`
  putMacFile(
    path,
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">${xmlValue(bundleInfo)}</plist>\n`
  )
  // The real reader invokes macOS plutil. Keep the Mach-O and file checks real
  // when the Darwin hook fixtures run on a Windows or Linux test host.
  if (process.platform !== "darwin") {
    t.mock.method(compatibility, "readInfoPlist", (requestedPath) => {
      assert.equal(requestedPath, path)
      return bundleInfo
    })
  }
}
