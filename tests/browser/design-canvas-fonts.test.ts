import { describe, expect, it, vi } from "vitest"
import { fontFamilyKey } from "../../src/shared/design-canvas-fonts"
import {
  fontEquivalents,
  resolveFontChoice,
  type FontLookup
} from "../../apps/design-canvas/src/font-resolution"
import { createFontNotice } from "../../apps/design-canvas/src/font-notice"

describe("offline font resolution", () => {
  it.each([
    ["darwin", "Microsoft YaHei", "PingFang SC"],
    ["win32", "PingFang SC", "Microsoft YaHei"],
    ["linux", "微软雅黑", "Noto Sans CJK SC"],
    ["linux", "SimSun", "Noto Serif CJK SC"],
    ["win32", "SF Pro", "Segoe UI"]
  ])("uses the native platform equivalent on %s", async (platform, family, equivalent) => {
    const host = vi.fn(
      async (name: string): Promise<FontLookup<string>> =>
        name === equivalent ? { status: "found", face: name } : { status: "missing" }
    )
    expect(await resolveFontChoice(family, platform, host)).toEqual({
      face: equivalent,
      equivalent: true,
      retryable: false
    })
    expect(host.mock.calls.slice(0, 2)).toEqual([[family], [equivalent]])
  })

  it("prefers the requested host face, then uses the appropriate offline pack", async () => {
    const host = vi.fn(
      async (): Promise<FontLookup<string>> => ({ status: "found", face: "localized PingFang" })
    )
    expect(await resolveFontChoice("苹方-简", "win32", host)).toMatchObject({
      equivalent: false,
      face: "localized PingFang"
    })
    expect(host).toHaveBeenCalledExactlyOnceWith("苹方-简")
    expect(await resolveFontChoice("Songti SC", "", undefined)).toMatchObject({
      bundled: "Noto Sans SC"
    })
    expect(await resolveFontChoice("Roboto", "", undefined)).toMatchObject({ bundled: "Inter" })
    expect(fontEquivalents("Uninstalled Brand", "win32")).toEqual({ bundled: undefined, local: [] })
  })

  it("keeps a cold or overloaded host distinct from a confirmed missing brand", async () => {
    const host = vi.fn(async (): Promise<FontLookup<string>> => ({ status: "retryable" }))
    expect(await resolveFontChoice("Uninstalled Brand", "win32", host)).toEqual({
      bundled: undefined,
      retryable: true
    })
    expect(await resolveFontChoice("PingFang SC", "linux", host)).toEqual({
      bundled: "Noto Sans SC",
      retryable: true
    })
    expect(host.mock.calls).toEqual([["Uninstalled Brand"], ["PingFang SC"]])
  })
})

describe("canvas font notice", () => {
  const missing = (...families: string[]) =>
    new Map(families.map((family) => [fontFamilyKey(family), family]))

  it("stays dismissed on acknowledgements, reordered results and reloads of the same document", () => {
    const notice = createFontNotice()
    notice.open("document-1")
    expect(notice.update(missing("Brand A", "Brand B"))).toEqual(["Brand A", "Brand B"])
    notice.dismiss()
    notice.open("document-1")
    expect(notice.update(missing("BRAND B", "Ｂｒａｎｄ　Ａ"))).toEqual([])
    expect(notice.update(missing())).toEqual([])
    expect(notice.update(missing("Brand A", "Brand C"))).toEqual(["Brand C"])
    expect(notice.update(missing("Brand A"))).toEqual([])
    notice.open("document-2")
    expect(notice.update(missing("Brand A"))).toEqual(["Brand A"])
  })

  it("clears a visible family after resolution, while retaining it during a retry", () => {
    const notice = createFontNotice()
    expect(notice.update(missing("Brand A"))).toEqual(["Brand A"])
    expect(notice.update(missing(), new Set(["brand a"]))).toEqual(["Brand A"])
    expect(notice.update(missing())).toEqual([])
  })

  it("carries dismissal across renderer recovery for the same open document", () => {
    const entries = new Map<string, string>()
    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        entries.set(key, value)
      }
    }
    const old = createFontNotice(storage)
    old.open("document/old-attachment")
    old.update(missing("Brand A"))
    old.dismiss()
    const recovered = createFontNotice(storage)
    recovered.open("document/old-attachment")
    expect(recovered.update(missing("Brand A", "Brand B"))).toEqual(["Brand B"])
    recovered.open("document/new-attachment")
    expect(recovered.update(missing("Brand A"))).toEqual(["Brand A"])
  })
})
