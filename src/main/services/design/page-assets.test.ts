import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import sharp from "sharp"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { DESIGN_PAGE_ASSET_MAX_BYTES } from "../../../shared/design-assets"
import { DesignPackageService, resolveDesignArtifactLayout } from "./design-package"
import { importDesignPageAssets, isForbiddenDesignHostPath, resolveDesignPageAssets, resolveManagedAssetDir } from "./page-assets"

let root: string
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "cmb-page-assets-")) })
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function layoutFor(isPackage: boolean) {
  const layout = resolveDesignArtifactLayout({ sessionId: "ds_images", fallbackRootDir: root,
    artifactPackage: isPackage ? { version: "pkg_test", entryPath: "pages/index.html", assetCount: 0, sourceKind: "zip" } : null })
  fs.mkdirSync(path.dirname(layout.entryFilePath), { recursive: true })
  fs.writeFileSync(layout.entryFilePath, "<html></html>")
  return layout
}

function sourceImage(format: "png" | "jpeg" | "webp" = "png", width = 3, height = 4) {
  return sharp({ create: { width, height, channels: 3, background: "red" } }).toFormat(format).toBuffer()
}

describe("host-owned design page assets", () => {
  it.each([false, true])("deduplicates by bytes and keeps the manifest private (package=%s)", async (isPackage) => {
    const layout = layoutFor(isPackage)
    const data = await sourceImage(isPackage ? "webp" : "png")
    const file = path.join(root, "品牌 图像✨.png")
    const duplicate = path.join(root, "same.png")
    fs.writeFileSync(file, data)
    fs.writeFileSync(duplicate, data)
    const [asset] = await importDesignPageAssets(layout, [file, duplicate])
    const hash = createHash("sha256").update(data).digest("hex")
    expect(asset).toMatchObject({ filename: "品牌 图像✨.png", width: 3, height: 4, sha256: hash, assetId: hash, bytes: data.length })
    const basename = `image-${hash.slice(0, 12)}.${isPackage ? "webp" : "png"}`
    expect(asset.relativeSrc).toBe(`./assets/user/${basename}`)
    expect(resolveManagedAssetDir(layout)).toBe(path.join(path.dirname(layout.entryFilePath), "assets/user"))
    expect(fs.readdirSync(resolveManagedAssetDir(layout))).toEqual([basename])
    expect(fs.readFileSync(path.resolve(path.dirname(layout.entryFilePath), asset.relativeSrc))).toEqual(data)
    expect(await importDesignPageAssets(layout, [duplicate])).toEqual([asset])
    const manifest = path.join(layout.artifactDir, `.host/page-assets/${isPackage ? "pkg_test" : "flat"}.json`)
    expect(JSON.parse(fs.readFileSync(manifest, "utf8"))).toEqual([asset])
    expect(isForbiddenDesignHostPath(path.relative(layout.artifactDir, manifest))).toBe(true)
    expect(resolveDesignPageAssets(layout, [hash]).get(hash)).toMatchObject({ relativeSrc: asset.relativeSrc, mimeType: asset.mimeType })
    expect(() => resolveDesignPageAssets(layout, ["../index.html"])).toThrow()
  })

  it("rejects SVG, malformed rasters, oversized rasters, oversized bytes, and excessive batch counts", async () => {
    const layout = layoutFor(false)
    const input = path.join(root, "image.png")
    for (const data of ['<svg width="3" height="4" xmlns="http://www.w3.org/2000/svg"></svg>', "not a raster", await sourceImage("jpeg", 10_000, 4_001)]) {
      fs.writeFileSync(input, data)
      await expect(importDesignPageAssets(layout, [input])).rejects.toThrow()
    }
    fs.truncateSync(input, DESIGN_PAGE_ASSET_MAX_BYTES + 1)
    await expect(importDesignPageAssets(layout, [input])).rejects.toThrow(/too large/)
    await expect(importDesignPageAssets(layout, Array.from({ length: 9 }, () => input))).rejects.toThrow(/8/)
    expect(fs.existsSync(resolveManagedAssetDir(layout))).toBe(false)
  })

  it("rejects redirected asset directories and copied manifest paths", async () => {
    const layout = layoutFor(false)
    const input = path.join(root, "valid.jpeg")
    fs.writeFileSync(input, await sourceImage("jpeg"))
    fs.symlinkSync(root, path.join(layout.packageRoot, "assets"), "dir")
    await expect(importDesignPageAssets(layout, [input])).rejects.toThrow(/符号链接/)
    fs.unlinkSync(path.join(layout.packageRoot, "assets"))
    const [asset] = await importDesignPageAssets(layout, [input])
    const manifest = path.join(layout.artifactDir, ".host/page-assets/flat.json")
    fs.writeFileSync(manifest, JSON.stringify([{ ...asset, relativeSrc: "./assets/user/../../outside.jpeg" }]))
    expect(() => resolveDesignPageAssets(layout, [asset.assetId])).toThrow(/清单/)
  })

  it("migrates a flat fallback workspace with its private manifest and original raster", async () => {
    const layout = layoutFor(false)
    const input = path.join(root, "logo.png")
    fs.writeFileSync(input, await sourceImage())
    const [asset] = await importDesignPageAssets(layout, [input])
    const workspace = fs.mkdtempSync(path.join(root, "chosen-"))
    const migration = await new DesignPackageService().migrateSessionArtifacts({
      sessionId: "ds_images", oldWorkspacePath: root, newWorkspacePath: workspace, artifactPath: layout.entryFilePath
    })
    await migration.commitCleanup()
    const next = resolveDesignArtifactLayout({ sessionId: "ds_images", workspacePath: workspace,
      fallbackRootDir: root, artifactPath: migration.newArtifactPath })
    expect(resolveDesignPageAssets(next, [asset.assetId]).get(asset.assetId)?.relativeSrc).toBe(asset.relativeSrc)
    expect(fs.existsSync(layout.artifactDir)).toBe(false)
  })
})
