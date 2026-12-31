import { mkdtemp, mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { fixtureFace, fontFixture, fontReader } from "../../../../../tests/support/font-fixture"
import { CanvasFontCatalog } from "./font-catalog"
import { readFontFaces } from "./font-sfnt"
import { installedMacFontAssets, systemRoots } from "./font-roots"

const temporary: string[] = []

async function folder() {
  const path = await mkdtemp(join(tmpdir(), "canvas-font-test-"))
  temporary.push(path)
  return path
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

async function ready(catalog: CanvasFontCatalog) {
  await expect
    .poll(
      async () => {
        const result = await catalog.request()
        return result.status === "catalog" && result.complete
      },
      { timeout: 7000 }
    )
    .toBe(true)
}

describe("system font discovery", () => {
  it("uses platform-native paths and recognizes macOS numeric asset generations", async () => {
    const asset = "/System/Library/AssetsV2/com_apple_MobileAsset_Font8/installed.asset/AssetData"
    expect(
      systemRoots("darwin", {}, "/Users/example", [asset, asset.replace("Font8", "FontOther")])
    ).toEqual([
      "/Users/example/Library/Fonts",
      "/Library/Fonts",
      asset,
      "/System/Library/Fonts/Supplemental",
      "/System/Library/Fonts"
    ])
    expect(
      systemRoots("win32", { SystemRoot: "D:\\Windows", LOCALAPPDATA: "E:\\Local" }, "E:\\User")
    ).toEqual(["E:\\Local\\Microsoft\\Windows\\Fonts", "D:\\Windows\\Fonts"])
    expect(systemRoots("win32", {}, "C:\\Users\\example")).toEqual(["C:\\Windows\\Fonts"])
    expect(systemRoots("linux", { XDG_DATA_HOME: "/data" }, "/home/example")).toEqual([
      "/data/fonts",
      "/home/example/.local/share/fonts",
      "/home/example/.fonts",
      "/usr/local/share/fonts",
      "/usr/share/fonts",
      "/run/host/fonts"
    ])
    expect(systemRoots("linux", { XDG_DATA_HOME: "relative" }, "/home/example")[0]).toBe(
      "/home/example/.local/share/fonts"
    )
    const temp = await folder()
    await mkdir(join(temp, "com_apple_MobileAsset_Font9", "installed.asset", "AssetData"), {
      recursive: true
    })
    await mkdir(join(temp, "com_apple_MobileAsset_FontBad", "installed.asset"), { recursive: true })
    expect(await installedMacFontAssets(temp)).toEqual([
      join(temp, "com_apple_MobileAsset_Font9", "installed.asset", "AssetData")
    ])
  })

  it("matches localized and PostScript names, exact styles and nearest weight independently of region", async () => {
    const root = await folder()
    await writeFile(
      join(root, "collection.OTC"),
      fontFixture([
        fixtureFace("Microsoft YaHei UI", "Bold", 700, { cff: true }),
        fixtureFace("Microsoft YaHei", "Regular", 400, {
          cff: true,
          names: [[16, "微软雅黑", 0x804]]
        }),
        fixtureFace("Microsoft YaHei", "Bold", 700, {
          cff: true,
          names: [
            [16, "微软雅黑", 0x804],
            [16, "微軟雅黑", 0x404],
            [6, "MicrosoftYaHei-Bold"]
          ]
        }),
        fixtureFace("PingFang SC", "Semibold", 600),
        fixtureFace("PingFang HK", "Medium", 500)
      ])
    )
    const catalog = new CanvasFontCatalog([root])
    expect(await catalog.request("unknown")).toMatchObject({
      status: "retryable",
      reason: "scanning"
    })
    await ready(catalog)
    for (const alias of [
      "微软雅黑",
      "微軟雅黑",
      "ＭＩＣＲＯＳＯＦＴ　ＹＡＨＥＩ",
      "microsoftyahei-bold"
    ]) {
      const result = await catalog.request(alias, "bold")
      expect(result).toMatchObject({
        status: "face",
        family: "Microsoft YaHei",
        weight: 700,
        match: "exact"
      })
      if (result.status === "face")
        expect(await readFontFaces(fontReader(Buffer.from(result.bytes)))).toMatchObject([
          { family: "Microsoft YaHei", weight: 700 }
        ])
    }
    expect(await catalog.request("PingFang SC", "Medium")).toMatchObject({
      status: "face",
      family: "PingFang SC",
      weight: 600,
      match: "closest"
    })
    expect(await catalog.request("pingfang sc", "Semi Bold")).toMatchObject({
      status: "face",
      match: "exact"
    })
    expect(await catalog.request("PingFang TC")).toEqual({ status: "missing" })
  })

  it("reaches a later root beyond the old global limit and deduplicates roots", async () => {
    const system = await folder()
    const user = await folder()
    for (let i = 0; i < 1605; i++) await writeFile(join(system, String(i)), "")
    await writeFile(join(user, "user.ttc"), fontFixture([fixtureFace("User font", "Regular", 400)]))
    const catalog = new CanvasFontCatalog([system, user, user])
    await ready(catalog)
    expect(await catalog.request()).toMatchObject({ fonts: [{ family: "User font" }] })
  })

  it("re-indexes an edited file and rejects a truncated or symlink replacement", async () => {
    const root = await folder()
    const file = join(root, "user.ttf")
    const build = (style: string, weight: number) =>
      fontFixture([fixtureFace("User font", style, weight)], 0)
    await writeFile(file, build("Regular", 400))
    const catalog = new CanvasFontCatalog([root])
    await ready(catalog)
    await writeFile(file, build("Medium", 500))
    expect(await catalog.request("User font", "Medium")).toMatchObject({
      status: "face",
      weight: 500
    })
    await truncate(file, 6)
    expect(await catalog.request("User font")).toMatchObject({ status: "missing" })

    if (process.platform !== "win32") {
      const outside = join(await folder(), "outside.ttf")
      await writeFile(outside, build("Bold", 700))
      await rm(file)
      await symlink(outside, file)
      const reloaded = new CanvasFontCatalog([root])
      await ready(reloaded)
      expect(await reloaded.request("User font")).toMatchObject({ status: "missing" })
    }
  })

  it.skipIf(process.platform === "win32")(
    "accepts a configured root alias and scans its canonical directory once",
    async () => {
      const root = await folder()
      const alias = join(await folder(), "configured-root")
      await symlink(root, alias, "dir")
      await writeFile(
        join(root, "font.ttf"),
        fontFixture([fixtureFace("Aliased Root", "Regular", 400)], 0)
      )
      const catalog = new CanvasFontCatalog([alias, root])
      await ready(catalog)
      expect(await catalog.request()).toMatchObject({
        fonts: [{ family: "Aliased Root", faces: [{ style: "Regular" }] }]
      })
      const onlyAlias = new CanvasFontCatalog([alias])
      await ready(onlyAlias)
      expect(await onlyAlias.request("Aliased Root")).toMatchObject({
        status: "face",
        family: "Aliased Root"
      })
    }
  )
})
