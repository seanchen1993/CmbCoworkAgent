import { defaultDesignTitle, defaultImportTitle, DESIGN_TITLE_LIMIT } from "./design-title.ts"
import type { DesignCreationOptions } from "./managed-design-session.ts"
import type { DesignPageRole } from "./design-group-route.ts"

export const DESIGN_ASSET_SCHEME = "design-asset"
export const DESIGN_ASSET_RUNTIME_PATH = "__cmb_runtime__/canvas.js"

export type DesignArtifactPackageSourceKind = "html" | "zip" | "prototype_zip"

export interface DesignArtifactPackageRef {
  version: string
  entryPath: string
  assetCount: number
  sourceKind: DesignArtifactPackageSourceKind
}

export type DesignPackageBatchDestination =
  | { kind: "new-group"; title: string }
  | { kind: "existing-group"; groupId: string }

export interface DesignPackageBatchCommitParams {
  stageId: string
  commandId: string
  target: "html" | "canvas"
  entryPaths: string[]
  destination: DesignPackageBatchDestination
  designSystemId?: string | null
  preferredModelId?: string
  initialSettings?: DesignCreationOptions["initialSettings"]
}

export interface DesignPackageBatchInfo {
  totalBytes: number
  fileCount: number
  maxHtmlPages: number
  maxCanvasPages: number
  pageTitles?: Record<string, string>
}

export interface DesignPackageBatchResult {
  status: "success" | "partial" | "failed" | "canceled"
  groupId?: string
  groupTitle?: string
  groupCreated: boolean
  primarySessionId?: string
  created: {
    entryPath: string
    sessionId: string
    title: string
    routePath?: string
    pageRole?: DesignPageRole
    warnings?: string[]
  }[]
  failures: { entryPath: string; reason: string }[]
}

export interface DesignPackageImportProgress {
  stageId: string
  commandId: string
  completed: number
  total: number
  entryPath: string
  phase: "preparing" | "copying" | "converting" | "saving"
  error?: string
}

export function packageBatchLimits(totalBytes: number, fileCount: number) {
  return {
    maxHtmlPages: Math.min(
      20,
      Math.floor(1024 ** 3 / (2 * Math.max(totalBytes, 1))),
      Math.floor(50_000 / Math.max(fileCount, 1))
    ),
    maxCanvasPages: 8
  }
}

/** Compute against the full ranked list, so filtering or retrying never renames a page. */
export function packagePageTitles(pages: string[], previews: Record<string, string> = {}) {
  const names = pages.map((page) =>
    defaultDesignTitle(
      previews[page] ?? "",
      /(^|\/)index\.html?$/i.test(page) ? "首页" : defaultImportTitle(page, "HTML 页面")
    )
  )
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  const used = new Set<string>()
  const next = new Map<string, number>()
  return Object.fromEntries(
    pages.map((page, i) => {
      const name = names[i]
      const parent = page.split("/").at(-2)
      const qualifier =
        counts.get(name)! > 1 && parent ? " · " + defaultDesignTitle(parent).slice(0, 48) : ""
      const base = name + qualifier
      let index = next.get(base) ?? 1
      let title: string
      do {
        const suffix = qualifier + (index === 1 ? "" : " (" + index + ")")
        title =
          Array.from(name)
            .slice(0, DESIGN_TITLE_LIMIT - Array.from(suffix).length)
            .join("")
            .trimEnd() + suffix
        index++
      } while (used.has(title))
      next.set(base, index)
      used.add(title)
      return [page, title]
    })
  )
}

export interface DesignPackageStageResult {
  batchInfo?: DesignPackageBatchInfo
  workspacePath?: string
  success: boolean
  canceled?: boolean
  stageId?: string
  sourceKind?: "html" | "zip"
  label?: string
  defaultTitle?: string
  pages?: string[]
  defaultEntryPath?: string
  error?: string
}

export interface DesignPackageStageRequest {
  requestId: string
  workspacePath?: string
  workspaceParentPath?: string
  expectedWorkspaceRevision?: number
  sessionId?: string
}

export type DesignPackageCommitParams = {
  stageId: string
  commandId?: string
  entryPath: string
  sessionId?: string | null
  workspacePath?: string
  designSystemId?: string | null
  preserveComposerDraft?: boolean
  title?: string
} & (
  | ({ createNew: true } & DesignCreationOptions)
  | { createNew: false; groupId?: never; initialSettings?: never }
)

export type DesignPreviewVariationId = "a" | "b" | null

export interface DesignAssetPreviewTicket {
  variationId?: DesignPreviewVariationId
  url: string
  origin: string
  token: string
  previewInstanceId: string
  revision: number
}
