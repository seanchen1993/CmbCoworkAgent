import { lstat, mkdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { parse } from "parse5"
import { DESIGN_CONVERSION_HTML_MAX_BYTES, type CanvasDomSource } from "../../../../shared/design-canvas"
import { htmlElements } from "../../../../shared/design-html-mutations"
import type { DesignSessionSnapshot } from "../../../../shared/managed-design-session"
import { materializeTweaks } from "../../../../shared/design-tweaks"
import {
  assertDesignPackagePath, copyDesignPackageFiles, resolveDesignArtifactLayout
} from "../design-package"
import { collectDesignEntryDependencies } from "../package-dependencies"

export type HtmlSessionSource = Extract<CanvasDomSource, { type: "html-session" }>

export async function prepareHtmlSessionInput(
  snapshot: DesignSessionSnapshot, source: HtmlSessionSource, directory: string, signal: AbortSignal
) {
  const { state } = snapshot
  if (!snapshot.workspacePath || !state.html.trim()) throw new Error("当前设计没有可转换的 HTML")
  if (source.variationId !== null && source.variationId !== "a" && source.variationId !== "b")
    throw new Error("设计方案无效")
  const html = materializeTweaks(state.html, state.tweaks, false)
  const hasPageScript = htmlElements(parse(html)).some((el) => el.tagName === "script" &&
    !el.attrs.some(({ name, value }) => name.startsWith("data-design-") ||
      (name === "type" && /^(?:application\/(?:json|design-tweaks\+json|ld\+json))$/i.test(value))))
  const preview = source.renderedPreview
  if (typeof preview?.html === "string" && Buffer.byteLength(preview.html) > DESIGN_CONVERSION_HTML_MAX_BYTES)
    throw new Error("待转换预览超过 15 MB 限制")
  const previewHtml = (hasPageScript || preview?.hasLiveControlState === true) && typeof preview?.html === "string" && preview.html.trim()
    ? materializeTweaks(preview.html, state.tweaks, false) : undefined
  const variation = source.variationId
  const variantStyle = variation
    ? `<style>#variation-${variation === "a" ? "b" : "a"}{display:none!important;}</style>` : ""
  const inputHtml = (previewHtml ?? html) + variantStyle
  if (Buffer.byteLength(inputHtml) > DESIGN_CONVERSION_HTML_MAX_BYTES)
    throw new Error("待转换 HTML 超过 15 MB 限制")

  let entry = "index.html"
  let files: string[] = []
  if (state.artifactPackage || state.artifactPath) {
    const workspace = await realpath(snapshot.workspacePath)
    const layout = resolveDesignArtifactLayout({
      sessionId: snapshot.id, workspacePath: snapshot.workspacePath,
      artifactPath: state.artifactPath, artifactPackage: state.artifactPackage,
      fallbackRootDir: workspace
    })
    const trackedEntry = !layout.isPackage && state.artifactPath
      ? path.resolve(state.artifactPath) : layout.entryFilePath
    const sourceEntry = path.join(workspace, path.relative(layout.workspaceRoot, trackedEntry))
    assertDesignPackagePath(workspace, sourceEntry, !layout.isPackage)
    const stat = await lstat(sourceEntry).catch((error: NodeJS.ErrnoException) => {
      if (!layout.isPackage && error.code === "ENOENT") return undefined
      throw error
    })
    if (stat) {
      if (!stat.isFile() || !/\.html?$/i.test(sourceEntry)) throw new Error("设计入口文件无效")
      const root = layout.isPackage ? path.join(workspace, path.relative(layout.workspaceRoot, layout.packageRoot))
        : path.dirname(sourceEntry)
      entry = path.relative(root, sourceEntry).split(path.sep).join("/")
      const dependencies = new Set([
        ...collectDesignEntryDependencies(root, entry, html),
        ...(previewHtml ? collectDesignEntryDependencies(root, entry, previewHtml) : [])
      ])
      dependencies.delete(entry)
      files = await copyDesignPackageFiles(root, dependencies, directory, signal)
    }
  }
  const destination = path.join(directory, entry)
  await mkdir(path.dirname(destination), { recursive: true })
  await writeFile(destination, inputHtml, { flag: "wx", signal })
  const viewport = preview && [preview.width, preview.height].every(
    value => Number.isInteger(value) && value > 0 && value <= 16_384
  ) ? { width: preview.width, height: preview.height } : undefined
  return { files: [...files, entry], entry, viewport }
}
