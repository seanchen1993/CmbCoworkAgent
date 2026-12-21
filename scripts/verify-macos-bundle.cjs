/* eslint-disable @typescript-eslint/no-require-imports -- shared with the CommonJS afterPack hook */
const { existsSync, readdirSync } = require("node:fs")
const { basename, join, posix } = require("node:path")
const compatibility = require("./macos-compatibility.cjs")

const minimumVersion = "12.0"

function macPtyDirectories(resources, arch) {
  const root = join(resources, "app.asar.unpacked", "node_modules", "node-pty")
  return [
    join(root, "build", "Release"),
    join(root, "build", "Debug"),
    join(root, "prebuilds", `darwin-${arch}`)
  ]
}

function isSystemPath(name) {
  const path = posix.normalize(name)
  return ["/usr/lib", "/System/Library"].some(
    (root) => path === root || path.startsWith(`${root}/`)
  )
}

function isLoaderPath(name) {
  return /^@(?:executable_path|loader_path|rpath)(?:\/|$)/.test(name)
}

function verifyMacBundle(appPath) {
  const contents = join(appPath, "Contents")
  const resources = join(contents, "Resources")
  const plistPath = join(contents, "Info.plist")
  const info = compatibility.readInfoPlist(plistPath)
  if (info.LSMinimumSystemVersion !== minimumVersion) {
    throw new Error(
      `${plistPath}: expected LSMinimumSystemVersion ${minimumVersion}, got ${info.LSMinimumSystemVersion}`
    )
  }
  function checkPlistMinimums(path, metadata) {
    for (const { key, version } of compatibility.getPlistMinimums(metadata, "arm64")) {
      if (compatibility.compareMacVersions(version, minimumVersion) > 0) {
        throw new Error(`${path}: ${key} ${version} exceeds macOS ${minimumVersion}`)
      }
    }
  }
  checkPlistMinimums(plistPath, info)
  const name = info.CFBundleExecutable
  if (
    typeof name !== "string" ||
    !name ||
    name !== basename(name) ||
    name === "." ||
    name === ".."
  ) {
    throw new Error(`${plistPath}: invalid CFBundleExecutable`)
  }
  const executable = join(contents, "MacOS", name)
  const ripgrep = join(resources, "bin", "darwin", "rg")
  // node-pty loads the first present module and runs the helper in that same directory.
  const activePty = macPtyDirectories(resources, "arm64").find((directory) =>
    existsSync(join(directory, "pty.node"))
  )
  if (!activePty) throw new Error(`${resources}: no active ARM64 node-pty module`)
  const spawnHelper = join(activePty, "spawn-helper")
  const frameworks = join(contents, "Frameworks")
  const imageModules = join(resources, "app.asar.unpacked", "node_modules", "@img")
  const vipsDirectory = join(imageModules, "sharp-libvips-darwin-arm64", "lib")
  const vipsLibraries = readdirSync(vipsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^libvips-cpp\..*\.dylib$/.test(entry.name))
    .map((entry) => entry.name)
  if (!vipsLibraries.length) throw new Error(`${vipsDirectory}: missing ARM64 libvips`)
  const required = new Set([
    executable,
    ripgrep,
    join(activePty, "pty.node"),
    spawnHelper,
    join(frameworks, "Electron Framework.framework", "Versions", "A", "Electron Framework"),
    join(imageModules, "sharp-darwin-arm64", "lib", "sharp-darwin-arm64.node"),
    ...vipsLibraries.map((library) => join(vipsDirectory, library))
  ])
  for (const suffix of ["", " (GPU)", " (Plugin)", " (Renderer)"]) {
    const helperName = `${name} Helper${suffix}`
    required.add(join(frameworks, `${helperName}.app`, "Contents", "MacOS", helperName))
  }

  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(path)
      } else if (entry.isFile()) {
        if (
          entry.name === "Info.plist" &&
          basename(directory) === "Contents" &&
          path !== plistPath
        ) {
          checkPlistMinimums(path, compatibility.readInfoPlist(path))
          continue
        }
        const slices = compatibility.readMachOSlices(path)
        if (slices.some((slice) => slice.arch === "arm64")) required.delete(path)
        for (const slice of slices) {
          if (slice.arch !== "arm64" && slice.arch !== "arm64e") continue
          if (!slice.minOS || compatibility.compareMacVersions(slice.minOS, minimumVersion) > 0) {
            throw new Error(
              `${path}: ${slice.arch} minos ${slice.minOS ?? "missing"} must be at most macOS ${minimumVersion}`
            )
          }
          for (const dylib of slice.dylibs) {
            if (!isSystemPath(dylib) && (path === ripgrep || !isLoaderPath(dylib))) {
              throw new Error(`${path}: incompatible dylib dependency ${dylib}`)
            }
          }
          for (const rpath of slice.rpaths) {
            if (path === ripgrep || (!isSystemPath(rpath) && !isLoaderPath(rpath))) {
              throw new Error(`${path}: incompatible rpath ${rpath}`)
            }
          }
        }
      }
    }
  }

  // The real framework binaries are reached via Versions/A. Relative symlinks
  // such as Versions/Current are skipped by the directory walk.
  walk(contents)
  if (required.size) throw new Error(`Missing ARM64 Mach-O: ${[...required].join(", ")}`)
  return { info, executable, ripgrep, spawnHelper }
}

module.exports = { verifyMacBundle, macPtyDirectories }
