import { fontFamilyKey } from "../../../src/shared/design-canvas-fonts"

const groups = [
  {
    aliases: ["DingTalk JinBuTi", "DingTalk-JinBuTi", "DingTalkJinBuTi", "钉钉进步体"],
    useLocalAliases: true,
    darwin: [],
    win32: [],
    linux: [],
    bundled: "Noto Sans SC"
  },
  {
    aliases: [
      "微软雅黑",
      "微软雅黑 UI",
      "微軟雅黑",
      "苹方-简",
      "蘋方-簡",
      "黑体",
      "思源黑体",
      "思源黑體",
      "文泉驿微米黑"
    ],
    darwin: ["PingFang SC", "Hiragino Sans GB"],
    win32: ["Microsoft YaHei", "Microsoft YaHei UI", "SimHei"],
    linux: ["Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Micro Hei"],
    bundled: "Noto Sans SC"
  },
  {
    aliases: ["宋体", "新宋体", "宋體", "新宋體", "宋体-简"],
    darwin: ["Songti SC"],
    win32: ["SimSun", "NSimSun"],
    linux: ["Noto Serif CJK SC", "Source Han Serif SC"],
    bundled: "Noto Sans SC"
  },
  {
    aliases: ["system-ui", "SF Pro Display", ".SF NS", "-apple-system", "BlinkMacSystemFont"],
    darwin: ["SF Pro Text", "SF Pro"],
    win32: ["Segoe UI", "Segoe UI Variable"],
    linux: ["Ubuntu", "Roboto", "Noto Sans"],
    bundled: "Inter"
  }
] as const

export function fontEquivalents(family: string, platform: string) {
  const name = fontFamilyKey(family)
  const group = groups.find(({ aliases, darwin, win32, linux }) =>
    [...aliases, ...darwin, ...win32, ...linux].some(
      (candidate) => fontFamilyKey(candidate) === name
    )
  )
  if (!group) return { local: [], bundled: undefined }
  const native =
    platform === "darwin" || platform === "win32" || platform === "linux" ? group[platform] : []
  const localAliases = "useLocalAliases" in group ? group.aliases : []
  return {
    local: [...new Set([...native, ...localAliases, ...group.darwin, ...group.win32, ...group.linux])].filter(
      (candidate) => fontFamilyKey(candidate) !== name
    ),
    bundled: group.bundled
  }
}

export type FontLookup<T> = { status: "found"; face: T } | { status: "missing" | "retryable" }

export async function resolveFontChoice<T>(
  family: string,
  platform: string,
  host?: (family: string) => Promise<FontLookup<T>>
): Promise<{ face?: T; bundled?: string; equivalent?: boolean; retryable: boolean }> {
  const equivalents = fontEquivalents(family, platform)
  if (host) {
    for (const candidate of [family, ...equivalents.local]) {
      const result = await host(candidate)
      if (result.status === "found")
        return { face: result.face, equivalent: candidate !== family, retryable: false }
      if (result.status === "retryable") return { bundled: equivalents.bundled, retryable: true }
    }
  }
  return { bundled: equivalents.bundled, retryable: false }
}
