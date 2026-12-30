import fsp from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { normalizeDesignGroupRoutePath } from "../../../shared/design-group-route"

export interface PrivateGroupStage {
  stageId: string
  root: string
  routesRoot: string
  insightRoot: string
  guideRoot: string
  deliverablesRoot: string
  runId: string
  sessionId: string
}

export interface GroupStagePage {
  routePath: string
  html: string
  assets?: Record<string, string | Uint8Array>
}

export interface DiscoveredGroupStagePage {
  /** Path relative to the private stage root. */
  stagePath: string
  routePath: string
  pageRole: "insight" | "screen" | "guide"
  html: string
}

export interface DiscoveredGroupStageDeliverable {
  relativePath: string
  content: string
  mimeType: string
}

export async function createPrivateStage(
  baseDir: string,
  runId: string,
  sessionId = runId
): Promise<PrivateGroupStage> {
  const root = await fsp.mkdtemp(path.join(baseDir, `.design-group-${randomUUID()}-`))
  const stage = {
    stageId: path.basename(root),
    root,
    routesRoot: path.join(root, "routes"),
    insightRoot: path.join(root, "insight"),
    guideRoot: path.join(root, "guide"),
    deliverablesRoot: path.join(root, "deliverables"),
    runId,
    sessionId
  }
  await fsp.mkdir(stage.routesRoot, { recursive: true })
  await fsp.mkdir(stage.insightRoot, { recursive: true })
  await fsp.mkdir(stage.guideRoot, { recursive: true })
  await fsp.mkdir(stage.deliverablesRoot, { recursive: true })
  await fsp.writeFile(
    path.join(stage.root, ".design-group-stage.json"),
    JSON.stringify({ runId, sessionId }),
    "utf8"
  )
  return stage
}

function safeStagePath(stage: PrivateGroupStage, relativePath: string): string {
  const normalized = normalizeDesignGroupRoutePath(relativePath)
  const target = path.resolve(stage.root, normalized)
  const root = path.resolve(stage.root)
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error("分组包路径越界")
  return target
}

export async function writeInsightArtifacts(stage: PrivateGroupStage, artifacts: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(artifacts)) {
    const target = safeStagePath(stage, relativePath)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, content, "utf8")
  }
}

export async function writePageArtifacts(stage: PrivateGroupStage, pages: readonly GroupStagePage[]): Promise<void> {
  for (const page of pages) {
    const target = safeStagePath(stage, page.routePath)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, page.html, "utf8")
    for (const [assetPath, content] of Object.entries(page.assets ?? {})) {
      const assetTarget = safeStagePath(stage, assetPath)
      await fsp.mkdir(path.dirname(assetTarget), { recursive: true })
      await fsp.writeFile(assetTarget, content)
    }
  }
}

export async function discardUnselectedPages(
  stage: PrivateGroupStage,
  selectedRoutes: readonly string[],
  preservedRoutes: readonly string[] = []
): Promise<void> {
  const normalize = (value: string) => normalizeDesignGroupRoutePath(value)
  const selected = new Set([...selectedRoutes, ...preservedRoutes].map(normalize))
  const htmlFiles = await walkFiles(stage.root, (relative) => /\.html?$/i.test(relative))
  const removedRoots = new Set<string>()
  for (const relative of htmlFiles) {
    const routeRelative = relative.startsWith("routes/") ? relative.slice("routes/".length) : relative
    if (selected.has(relative) || selected.has(routeRelative)) continue
    await fsp.rm(path.join(stage.root, ...relative.split("/")), { force: true })
    if (!relative.startsWith("routes/")) continue
    const pageRoot = path.dirname(path.join(stage.root, ...relative.split("/")))
    if (pageRoot === stage.routesRoot || removedRoots.has(pageRoot)) continue
    const remaining = await walkFiles(pageRoot, (item) => /\.html?$/i.test(item))
    if (!remaining.length) {
      await fsp.rm(pageRoot, { recursive: true, force: true })
      removedRoots.add(pageRoot)
    }
  }
}

async function walkFiles(root: string, predicate: (relativePath: string) => boolean): Promise<string[]> {
  const files: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(target)
      else {
        const relative = path.relative(root, target).replace(/\\/g, "/")
        if (predicate(relative)) files.push(relative)
      }
    }
  }
  await walk(root)
  return files.sort()
}

/** Discover the frozen HTML candidates under the host-owned stage convention. */
export async function discoverStagedHtmlPages(stage: PrivateGroupStage): Promise<DiscoveredGroupStagePage[]> {
  const files = await walkFiles(stage.root, (relative) => /\.html?$/i.test(relative))
  const pages: DiscoveredGroupStagePage[] = []
  for (const stagePath of files) {
    const first = stagePath.split("/", 1)[0]
    const pageRole = first === "insight" ? "insight" : first === "guide" ? "guide" : "screen"
    pages.push({
      stagePath,
      routePath: normalizeDesignGroupRoutePath(stagePath),
      pageRole,
      html: await fsp.readFile(path.join(stage.root, ...stagePath.split("/")), "utf8")
    })
  }
  return pages
}

/** Discover Markdown deliverables. Files under deliverables/ omit that prefix. */
export async function discoverStagedMarkdownDeliverables(
  stage: PrivateGroupStage
): Promise<DiscoveredGroupStageDeliverable[]> {
  const files = await walkFiles(stage.root, (relative) => /\.md$/i.test(relative))
  return Promise.all(files.map(async (stagePath) => {
    const relativePath = stagePath.startsWith("deliverables/")
      ? stagePath.slice("deliverables/".length)
      : stagePath
    return {
      relativePath: normalizeDesignGroupRoutePath(relativePath),
      content: await fsp.readFile(path.join(stage.root, ...stagePath.split("/")), "utf8"),
      mimeType: "text/markdown"
    }
  }))
}

export async function commitStage(stage: PrivateGroupStage, destinationRoot: string): Promise<void> {
  await fsp.mkdir(destinationRoot, { recursive: true })
  await fsp.cp(stage.root, destinationRoot, { recursive: true, errorOnExist: false, force: true })
}

export async function rollbackStage(stage: PrivateGroupStage): Promise<void> {
  await fsp.rm(stage.root, { recursive: true, force: true })
}

