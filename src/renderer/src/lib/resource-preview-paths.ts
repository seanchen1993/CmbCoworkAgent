import type { WorkspaceFilePreviewWorkspacePathKind } from "../../../shared/workspace-file-preview"
import { normalizeGitWorkspacePathKey } from "../../../shared/workspace-path"

export interface ResolvedResourcePreviewPaths {
  inputPath: string
  fullPath: string
  workspaceFilePath: string
  workspacePathKind: WorkspaceFilePreviewWorkspacePathKind
  inWorkspace: boolean
  workspaceKnown: boolean
  inputIsAbsolute: boolean
}

export interface ResourcePreviewFileSourceProps {
  filePath: string
  externalFullPath?: string
  workspacePathKind?: WorkspaceFilePreviewWorkspacePathKind
}

function comparisonPath(filePath: string, windowsStyle: boolean): string {
  return windowsStyle ? filePath.toLocaleLowerCase("en-US") : filePath
}

function isWindowsAbsolutePath(filePath: string): boolean {
  return (
    /^[a-zA-Z]:\//.test(filePath) ||
    /^\/\/[^/]+\/[^/]+(?:\/|$)/.test(filePath) ||
    /^\/\/\?\/UNC\/[^/]+\/[^/]+(?:\/|$)/i.test(filePath)
  )
}

export function normalizeLexicalPath(filePath: string, nativePosix = false): string {
  const normalized = nativePosix ? filePath : filePath.replace(/\\/g, "/")
  let root = ""
  let remainder = normalized
  let absolute = false
  const extendedUncRoot = nativePosix ? null : normalized.match(/^(\/\/\?\/UNC\/[^/]+\/[^/]+)(?:\/|$)/i)
  const uncRoot = nativePosix || extendedUncRoot ? null : normalized.match(/^(\/\/[^/]+\/[^/]+)(?:\/|$)/)
  const driveRoot = nativePosix ? null : normalized.match(/^([a-zA-Z]:)\//)

  if (extendedUncRoot) {
    root = extendedUncRoot[1]
    remainder = normalized.slice(extendedUncRoot[0].length)
    absolute = true
  } else if (uncRoot) {
    root = uncRoot[1]
    remainder = normalized.slice(uncRoot[0].length)
    absolute = true
  } else if (driveRoot) {
    root = `${driveRoot[1]}/`
    remainder = normalized.slice(driveRoot[0].length)
    absolute = true
  } else if (normalized.startsWith("/")) {
    root = "/"
    remainder = normalized.replace(/^\/+/, "")
    absolute = true
  }

  const segments: string[] = []
  for (const segment of remainder.split("/")) {
    if (!segment || segment === ".") continue
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop()
      } else if (!absolute) {
        segments.push(segment)
      }
      continue
    }
    segments.push(segment)
  }

  const suffix = segments.join("/")
  if (!root) return suffix
  if (root.endsWith("/")) return `${root}${suffix}`
  return suffix ? `${root}/${suffix}` : root
}

function trimWorkspaceTrailingSeparators(workspacePath: string, nativePosix = false): string {
  const normalized = normalizeLexicalPath(workspacePath, nativePosix)
  if (normalized === "/" || /^[a-zA-Z]:\/$/.test(normalized)) return normalized
  return normalized.replace(/\/+$/, "")
}

function isPathWithinWorkspace(fullPath: string, workspace: string): boolean {
  const windowsStyle = isWindowsAbsolutePath(fullPath) && isWindowsAbsolutePath(workspace)
  const comparableFullPath = comparisonPath(fullPath, windowsStyle)
  const comparableWorkspace = comparisonPath(workspace, windowsStyle)
  const workspaceBoundary = comparableWorkspace.endsWith("/")
    ? comparableWorkspace
    : `${comparableWorkspace}/`
  return (
    comparableFullPath === comparableWorkspace || comparableFullPath.startsWith(workspaceBoundary)
  )
}

/**
 * Infer ordinary OS path semantics for tool arguments. File-tree callers must
 * pass `relative` explicitly because their historical `/src/file.ts` values
 * are index keys, not POSIX absolute paths.
 */
export function inferWorkspacePreviewPathKind(
  filePath: string,
  platform: NodeJS.Platform = "linux"
): Exclude<WorkspaceFilePreviewWorkspacePathKind, "auto"> {
  const input = filePath.trim()
  const normalized = input.replace(/\\/g, "/")
  if (isWindowsAbsolutePath(normalized)) return "absolute"
  if (platform === "win32") return /^[\\/]/.test(input) ? "absolute" : "relative"
  return input.startsWith("/") ? "absolute" : "relative"
}

export function canPreviewRecordedWorkspacePath(absolutePath: string, platform: NodeJS.Platform): boolean {
  // The card emits an absolute path. Allow it only if the preview resolver
  // preserves that path, including literal POSIX filename characters.
  const resolved = resolveResourcePreviewPaths(absolutePath, null, platform, "absolute")
  const expected = platform === "win32" ? absolutePath.replace(/\\/g, "/") : absolutePath
  return resolved.inputIsAbsolute && resolved.inputPath === expected
}

/** Join the verified root and relative file without changing literal POSIX names. */
export function canonicalWorkspacePreviewFileKey(root: string, filePath: string): string {
  return normalizeGitWorkspacePathKey(`${normalizeGitWorkspacePathKey(root)}/${filePath}`)
}

export function matchesRecordedWorkspacePreviewPath(
  preview: ResolvedResourcePreviewPaths,
  recordedPath: string,
  platform: NodeJS.Platform,
  canonicalWorkspacePath?: string
): boolean {
  const windows = platform === "win32"
  const macOS = platform === "darwin"
  function compare(filePath: string) {
    const relative = windows ? filePath.replace(/\\/g, "/") : filePath
    // A match reloads the original preview path. Case-sensitive volumes can
    // therefore tolerate an extra reload when two distinct filenames match.
    return comparisonPath(macOS ? relative.normalize("NFC") : relative, windows || macOS)
  }
  const recorded = compare(recordedPath)
  return (
    (preview.inWorkspace && compare(preview.workspaceFilePath.slice(1)) === recorded) ||
    (canonicalWorkspacePath !== undefined && compare(canonicalWorkspacePath) === recorded)
  )
}

export function resolveResourcePreviewPaths(
  filePath: string,
  workspacePath: string | null,
  platform: NodeJS.Platform = "linux",
  requestedPathKind?: WorkspaceFilePreviewWorkspacePathKind
): ResolvedResourcePreviewPaths {
  const trimmedInput = filePath.trim()
  // An explicit native absolute path must keep its original workspace spelling.
  // A backslash is a filename character on POSIX, including in the workspace root.
  const nativePosix =
    platform !== "win32" &&
    requestedPathKind === "absolute" &&
    trimmedInput.startsWith("/") &&
    !trimmedInput.startsWith("//")
  // The filesystem accepts both "report" and "report ". Keep their native
  // absolute paths distinct when the caller already supplied a literal path.
  const rawInput = nativePosix ? filePath.trimStart() : trimmedInput.replace(/\\/g, "/")
  const input = normalizeLexicalPath(rawInput, nativePosix)
  const workspacePathKind = requestedPathKind ?? inferWorkspacePreviewPathKind(filePath, platform)
  const inputIsAbsolute = inferWorkspacePreviewPathKind(filePath, platform) === "absolute"
  if (!workspacePath) {
    return {
      inputPath: input,
      fullPath: input,
      workspaceFilePath: input,
      workspacePathKind,
      inWorkspace: false,
      workspaceKnown: false,
      inputIsAbsolute
    }
  }

  const workspace = trimWorkspaceTrailingSeparators(workspacePath, nativePosix)
  const absoluteCandidateIsInWorkspace = inputIsAbsolute && isPathWithinWorkspace(input, workspace)
  const resolveAgainstWorkspace =
    workspacePathKind === "relative" ||
    (workspacePathKind === "auto" && !absoluteCandidateIsInWorkspace)
  const workspaceSeparator = workspace.endsWith("/") ? "" : "/"
  const fullPath = resolveAgainstWorkspace
    ? normalizeLexicalPath(`${workspace}${workspaceSeparator}${rawInput.replace(/^\/+/, "")}`)
    : input
  const inWorkspace = isPathWithinWorkspace(fullPath, workspace)

  if (!inWorkspace) {
    return {
      inputPath: input,
      fullPath,
      workspaceFilePath: input,
      workspacePathKind,
      inWorkspace: false,
      workspaceKnown: true,
      inputIsAbsolute
    }
  }

  const relativePath = fullPath.slice(workspace.length).replace(/^\/+/, "")
  return {
    inputPath: input,
    fullPath,
    workspaceFilePath: `/${relativePath}`,
    workspacePathKind,
    inWorkspace: true,
    workspaceKnown: true,
    inputIsAbsolute
  }
}

/**
 * A missing renderer-side workspace path is not proof that a file is external:
 * thread metadata is restored asynchronously. During that window, keep an
 * ungranted request on the workspace route and let the main process resolve the
 * authoritative workspace root. Once the workspace is known, an outside path
 * still requires an explicit main-issued capability.
 */
export function selectResourcePreviewFileSource(
  resolved: ResolvedResourcePreviewPaths,
  hasExternalAuthorization: boolean
): ResourcePreviewFileSourceProps {
  if (hasExternalAuthorization) {
    const externalPath = resolved.inputIsAbsolute ? resolved.inputPath : resolved.fullPath
    return { filePath: externalPath, externalFullPath: externalPath }
  }
  if (resolved.inWorkspace || !resolved.workspaceKnown) {
    return {
      filePath: resolved.inputPath,
      workspacePathKind: resolved.workspacePathKind
    }
  }
  // The renderer knows this path is outside the hydrated workspace, but it has
  // no trusted-source capability. Keep it on the external route so FileViewer
  // rejects it before issuing any disk request.
  return { filePath: resolved.fullPath, externalFullPath: resolved.fullPath }
}

export function compactWorkspaceRequestPath(
  filePath: string, workspacePath: string | null | undefined, platform: NodeJS.Platform, pathKind?: "absolute"
) {
  const windows = platform === "win32"
  if (!workspacePath || filePath.includes("\0") ||
      filePath.split(windows ? /[/\\]/ : "/").includes("..")) return undefined
  const isAbsolute = pathKind === "absolute" || (windows
    ? inferWorkspacePreviewPathKind(filePath, platform) === "absolute"
    : filePath.startsWith("/"))
  const separator = workspacePath.endsWith("/") || (windows && workspacePath.endsWith("\\")) ? "" : "/"
  // Appending before resolving preserves spaces and literal POSIX backslashes in old tool input.
  const absolutePath = isAbsolute ? filePath : `${workspacePath}${separator}${filePath}`
  const absolute = resolveResourcePreviewPaths(absolutePath, workspacePath, platform, "absolute")
  if (!absolute.inWorkspace || !canPreviewRecordedWorkspacePath(absolute.fullPath, platform)) return undefined
  return absolute
}
