import { lstat, opendir } from "node:fs/promises"
import { join, posix, win32 } from "node:path"

export const MACOS_FONT_ASSETS = "/System/Library/AssetsV2"
const fontAsset = /^com_apple_MobileAsset_Font\d+$/u

export function systemRoots(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
  assetDirectories: readonly string[] = []
): string[] {
  if (platform === "darwin") {
    return [
      posix.join(home, "Library/Fonts"),
      "/Library/Fonts",
      ...assetDirectories.filter((directory) => {
        const parts = posix.relative(MACOS_FONT_ASSETS, posix.normalize(directory)).split("/")
        return (
          parts.length === 3 &&
          fontAsset.test(parts[0]) &&
          parts[1].endsWith(".asset") &&
          parts[2] === "AssetData"
        )
      }),
      "/System/Library/Fonts/Supplemental",
      "/System/Library/Fonts"
    ]
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA
    const windows = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows"
    return [
      ...(local && win32.isAbsolute(local) ? [win32.join(local, "Microsoft/Windows/Fonts")] : []),
      win32.join(win32.isAbsolute(windows) ? windows : "C:\\Windows", "Fonts")
    ]
  }
  const data = env.XDG_DATA_HOME
  return [
    ...new Set([
      ...(data && posix.isAbsolute(data) ? [posix.join(data, "fonts")] : []),
      posix.join(home, ".local/share/fonts"),
      posix.join(home, ".fonts"),
      "/usr/local/share/fonts",
      "/usr/share/fonts",
      "/run/host/fonts"
    ])
  ]
}

export async function installedMacFontAssets(base = MACOS_FONT_ASSETS): Promise<string[]> {
  const roots: string[] = []
  const directory = await opendir(base).catch(() => null)
  if (!directory) return roots
  let entries = 0
  for await (const entry of directory) {
    if (++entries > 1024 || roots.length >= 512) break
    if (!entry.isDirectory() || !fontAsset.test(entry.name)) continue
    const parent = join(base, entry.name)
    const assets = await opendir(parent).catch(() => null)
    if (!assets) continue
    let visited = 0
    for await (const asset of assets) {
      if (++visited > 1024 || roots.length >= 512) break
      if (asset.isDirectory() && asset.name.endsWith(".asset")) {
        const data = join(parent, asset.name, "AssetData")
        if ((await lstat(data).catch(() => null))?.isDirectory()) roots.push(data)
      }
    }
  }
  return roots.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
}
