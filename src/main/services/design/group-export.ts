import fsp from "node:fs/promises"
import { existsSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import type { DesignGroupExportManifest, DesignGroupExportRequest, DesignGroupExportResult } from "../../../shared/design-group-export.ts"
import { normalizeDesignGroupRoutePath, resolveDesignGroupRoute, type DesignGroupRoute } from "../../../shared/design-group-route.ts"
import type { DesignSessionSnapshot } from "../../../shared/managed-design-session.ts"
import { materializeTweaks } from "../../../shared/design-tweaks.ts"
import { collectDesignEntryDependencies } from "./package-dependencies.ts"
import { listPackageFilesRelative, resolveDesignArtifactLayout } from "./design-package.ts"
import { writeZipFromDirectoryStreaming } from "./streaming-zip.ts"

type ExportSession = DesignSessionSnapshot

type ExportSource = {
  packageRoot: string
  entryPath: string
  files: string[]
  protectedRoots: string[]
}

function sourceFiles(
  session: ExportSession,
  root: string,
  routeEntries: ReadonlySet<string>,
  routePaths: ReadonlySet<string>
): ExportSource {
  const layout = resolveDesignArtifactLayout({
    sessionId: session.id,
    workspacePath: session.workspacePath,
    artifactPath: session.state.artifactPath,
    artifactPackage: session.state.artifactPackage,
    fallbackRootDir: root
  })
  const html = materializeTweaks(session.state.html, session.state.tweaks)
  const allFiles = layout.isPackage
    ? listPackageFilesRelative(layout.packageRoot)
    : [...collectDesignEntryDependencies(layout.packageRoot, layout.entryRelativePath, html)]
  const files = allFiles.filter((relative) => {
    if (!/\.html?$/i.test(relative) || relative === layout.entryRelativePath) return true
    return !routeEntries.has(relative) && !routePaths.has(relative)
  })
  if (!files.includes("mermaid.min.js") && existsSync(path.join(layout.packageRoot, "mermaid.min.js")))
    files.push("mermaid.min.js")
  return {
    packageRoot: layout.packageRoot,
    entryPath: layout.entryRelativePath,
    files,
    protectedRoots: [layout.artifactsRoot, layout.packageRoot]
  }
}

function canonicalPath(candidate: string): string {
  const absolute = path.resolve(candidate)
  const suffix: string[] = []
  let cursor = absolute
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor)
    if (parent === cursor) return absolute
    suffix.unshift(path.basename(cursor))
    cursor = parent
  }
  return path.resolve(realpathSync(cursor), ...suffix)
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export class GroupExportService {
  private readonly deps: {
    listRoutes: (groupId: string) => DesignGroupRoute[]
    listSessions: (groupId: string) => ExportSession[]
    fallbackRoot: string
    listDeliverables?: (groupId: string) => Array<{ relativePath: string; mimeType: string; contentHash?: string; content?: string }>
  }

  constructor(deps: {
    listRoutes: (groupId: string) => DesignGroupRoute[]
    listSessions: (groupId: string) => ExportSession[]
    fallbackRoot: string
    listDeliverables?: (groupId: string) => Array<{ relativePath: string; mimeType: string; contentHash?: string; content?: string }>
  }) {
    this.deps = deps
  }

  private materializeRoutes(
    groupId: string,
    sessions: ExportSession[],
    persisted: DesignGroupRoute[]
  ): DesignGroupRoute[] {
    const routes = [...persisted]
    const routeBySession = new Map(routes.map((route) => [route.sessionId, route]))
    const usedPaths = new Set(routes.map((route) => route.routePath))
    for (const session of [...sessions].sort((left, right) => left.id.localeCompare(right.id))) {
      if (routeBySession.has(session.id)) continue
      const layout = resolveDesignArtifactLayout({
        sessionId: session.id,
        workspacePath: session.workspacePath,
        artifactPath: session.state.artifactPath,
        artifactPackage: session.state.artifactPackage,
        fallbackRootDir: this.deps.fallbackRoot
      })
      if (!layout.entryRelativePath || (!session.state.html.trim() && !existsSync(layout.entryFilePath)))
        throw new Error(`设计会话没有可导出的 HTML：${session.id}`)
      const entryPath = normalizeDesignGroupRoutePath(layout.entryRelativePath)
      const entryName = path.posix.basename(entryPath)
      let routePath = entryPath
      if (usedPaths.has(routePath)) routePath = `pages/${session.id}/${entryName}`
      let suffix = 2
      while (usedPaths.has(routePath)) {
        routePath = `pages/${session.id}/${path.posix.basename(entryName, path.posix.extname(entryName))}-${suffix++}${path.posix.extname(entryName)}`
      }
      routePath = normalizeDesignGroupRoutePath(routePath)
      const route: DesignGroupRoute = {
        groupId,
        routePath,
        sessionId: session.id,
        pageRole: session.route?.pageRole ?? (session.meta.kind === "canvas" ? "canvas" : "screen"),
        sourceEntryPath: entryPath,
        revision: session.state.canvas?.revision ?? session.state.artifactRevision ?? 0,
        createdAt: session.meta.createdAt,
        updatedAt: session.meta.updatedAt
      }
      routes.push(route)
      routeBySession.set(session.id, route)
      usedPaths.add(routePath)
    }
    return routes
  }

  snapshotGroup(groupId: string): { routes: DesignGroupRoute[]; sessions: ExportSession[]; fingerprint: string } {
    const persistedRoutes = this.deps.listRoutes(groupId)
    const sessions = this.deps.listSessions(groupId)
    const sessionMap = new Map(sessions.map((session) => [session.id, session]))
    for (const route of persistedRoutes) if (!sessionMap.has(route.sessionId)) throw new Error(`路由对应的设计会话不存在：${route.routePath}`)
    const routes = this.materializeRoutes(groupId, sessions, persistedRoutes)
    const routeFingerprint = routes
      .map((route) => [route.routePath, route.sessionId, route.revision])
      .sort(([left], [right]) => String(left).localeCompare(String(right)))
    const sessionFingerprint = sessions
      .map((session) => [session.id, session.seq, session.state.artifactRevision ?? 0])
      .sort(([left], [right]) => String(left).localeCompare(String(right)))
    return { routes, sessions, fingerprint: JSON.stringify({ routes: routeFingerprint, sessions: sessionFingerprint }) }
  }

  private async materializeSession(
    route: DesignGroupRoute,
    session: ExportSession,
    stageRoot: string,
    writtenFiles: Map<string, string>,
    routeEntries: ReadonlySet<string>,
    routePaths: ReadonlySet<string>
  ): Promise<void> {
    const source = sourceFiles(session, this.deps.fallbackRoot, routeEntries, routePaths)
    const html = materializeTweaks(session.state.html, session.state.tweaks)
    const targetEntry = path.join(stageRoot, ...route.routePath.split("/"))
    const targetDir = path.dirname(targetEntry)
    await fsp.mkdir(targetDir, { recursive: true })
    for (const relative of source.files) {
      const sourcePath = path.join(source.packageRoot, ...relative.split("/"))
      const stat = await fsp.lstat(sourcePath)
      if (stat.isSymbolicLink()) throw new Error(`组导出资源不可为符号链接：${relative}`)
      if (!stat.isFile()) continue
      const relativeFromEntry = path.posix.relative(path.posix.dirname(source.entryPath), relative)
      const destinationRelative = route.routePath === source.entryPath
        ? path.posix.normalize(relative)
        : path.posix.normalize(path.posix.join(path.posix.dirname(route.routePath), relativeFromEntry))
      const stageCanonical = path.resolve(stageRoot)
      const destination = path.resolve(stageRoot, ...destinationRelative.split("/"))
      if (!isInside(stageCanonical, destination)) throw new Error(`资源路径越界：${relative}`)
      const normalizedDestination = path.relative(stageRoot, destination).split(path.sep).join("/")
      await fsp.mkdir(path.dirname(destination), { recursive: true })
      const previousOwner = writtenFiles.get(normalizedDestination)
      if (previousOwner && previousOwner !== session.id) {
        const [existing, incoming] = await Promise.all([fsp.readFile(destination), fsp.readFile(sourcePath)])
        if (!existing.equals(incoming)) throw new Error(`组导出资源冲突：${normalizedDestination}`)
      }
      await fsp.copyFile(sourcePath, destination)
      writtenFiles.set(normalizedDestination, session.id)
    }
    const entryRelative = route.routePath
    const previousOwner = writtenFiles.get(entryRelative)
    if (previousOwner && previousOwner !== session.id) {
      const existing = await fsp.readFile(targetEntry).catch(() => Buffer.alloc(0))
      if (!existing.equals(Buffer.from(html))) throw new Error(`组导出入口冲突：${entryRelative}`)
    }
    await fsp.writeFile(targetEntry, html, "utf8")
    writtenFiles.set(entryRelative, session.id)
  }

  async materializeDeliverables(groupId?: string, stageRoot?: string): Promise<DesignGroupExportManifest["deliverables"]> {
    const rows = groupId ? this.deps.listDeliverables?.(groupId) ?? [] : []
    for (const row of rows) {
      if (!stageRoot || row.content === undefined) continue
      const relativePath = normalizeDesignGroupRoutePath(row.relativePath)
      const target = path.resolve(stageRoot, ...relativePath.split("/"))
      if (!isInside(path.resolve(stageRoot), target)) throw new Error(`交付物路径越界：${row.relativePath}`)
      await fsp.mkdir(path.dirname(target), { recursive: true })
      await fsp.writeFile(target, row.content, "utf8")
    }
    return rows.map(({ relativePath, mimeType, contentHash }) => ({ relativePath, mimeType, contentHash }))
  }

  async validateMaterializedRoutes(stageRoot: string, routes: DesignGroupRoute[]): Promise<void> {
    const routeSet = new Set(routes.map((route) => route.routePath))
    for (const route of routes) {
      const file = path.join(stageRoot, ...route.routePath.split("/"))
      const html = await fsp.readFile(file, "utf8")
      const links = [...html.matchAll(/\b(?:href|action)\s*=\s*["']([^"']+)["']/gi)].map((match) => match[1])
      for (const link of links) {
        if (!link || /^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith("/") || link.startsWith("//") || link.startsWith("#")) continue
        const target = resolveDesignGroupRoute(route.routePath, link)
        if (/\.html?$/i.test(target) && !routeSet.has(target))
          throw new Error(`组内链接不存在：${route.routePath} -> ${target}`)
      }
    }
  }

  async writeZip(stageRoot: string, outputPath: string): Promise<void> {
    const temporaryPath = path.join(path.dirname(outputPath), `.${path.basename(outputPath)}-${randomUUID()}.tmp`)
    try {
      await writeZipFromDirectoryStreaming(stageRoot, temporaryPath, {})
      await fsp.rename(temporaryPath, outputPath)
    } finally {
      await fsp.rm(temporaryPath, { force: true }).catch(() => undefined)
    }
  }

  async writeFolder(stageRoot: string, outputPath: string): Promise<void> {
    await fsp.mkdir(outputPath, { recursive: true })
    await fsp.cp(stageRoot, outputPath, { recursive: true, force: true, errorOnExist: false })
  }

  async cleanupExportStaging(stageRoot: string): Promise<void> {
    await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => undefined)
  }

  async export(request: DesignGroupExportRequest): Promise<DesignGroupExportResult> {
    const snapshot = this.snapshotGroup(request.groupId)
    const stageRoot = await fsp.mkdtemp(path.join(os.tmpdir(), `design-group-export-${randomUUID()}-`))
    try {
      const sessions = new Map(snapshot.sessions.map((session) => [session.id, session]))
      const writtenFiles = new Map<string, string>()
      const routeEntries = new Set(snapshot.routes.map((route) => route.sourceEntryPath))
      const routePaths = new Set(snapshot.routes.map((route) => route.routePath))
      const protectedRoots = new Set<string>()
      for (const session of snapshot.sessions) {
        for (const protectedRoot of sourceFiles(session, this.deps.fallbackRoot, routeEntries, routePaths).protectedRoots)
          protectedRoots.add(canonicalPath(protectedRoot))
      }
      const destination = request.destinationPath
      if (!destination) throw new Error("请选择组导出目标")
      const canonicalDestination = canonicalPath(destination)
      if ([...protectedRoots].some((protectedRoot) => isInside(protectedRoot, canonicalDestination)))
        throw new Error("导出目标不能位于设计源文件或 .cmb-design 目录内")
      for (const route of snapshot.routes) {
        const session = sessions.get(route.sessionId)
        if (!session) throw new Error(`路由对应的设计会话不存在：${route.routePath}`)
        await this.materializeSession(route, session, stageRoot, writtenFiles, routeEntries, routePaths)
      }
      const deliverables = await this.materializeDeliverables(request.groupId, stageRoot)
      await this.validateMaterializedRoutes(stageRoot, snapshot.routes)
      const manifest: DesignGroupExportManifest = {
        groupId: request.groupId,
        revision: snapshot.fingerprint,
        routes: snapshot.routes.map(({ routePath, sessionId, pageRole }) => ({ routePath, sessionId, pageRole })),
        deliverables
      }
      const after = this.snapshotGroup(request.groupId)
      if (after.fingerprint !== snapshot.fingerprint) throw new Error("导出期间设计组发生变化，请重试")
      if (request.format === "zip") await this.writeZip(stageRoot, destination)
      else await this.writeFolder(stageRoot, destination)
      return {
        success: true,
        format: request.format,
        ...(request.format === "zip" ? { filePath: destination } : { folderPath: destination }),
        manifest
      }
    } catch (error) {
      return {
        success: false,
        format: request.format,
        error: error instanceof Error ? error.message : String(error)
      }
    } finally {
      await this.cleanupExportStaging(stageRoot)
    }
  }
}
