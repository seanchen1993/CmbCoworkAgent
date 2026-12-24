import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync
} from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { randomUUID } from "node:crypto"
import type { DesignSessionSnapshot } from "../../../shared/managed-design-session"

export const DESIGN_WORKSPACE_POLICY_VERSION = 1
const DESIGN_SESSION_ID = /^ds_[a-zA-Z0-9_-]{1,128}$/

export function canonicalDesignDirectory(path: unknown): string {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("请选择有效的设计工作目录")
  try {
    const canonical = realpathSync(path)
    if (statSync(canonical).isDirectory()) return canonical
  } catch {
    /* The directory may have been removed or disconnected. */
  }
  throw new Error("设计工作目录不可用，请重新选择")
}

export function canonicalRequirementDesignDirectory(path: string): string {
  const canonical = canonicalDesignDirectory(path)
  const expected = resolve(path)
  // macOS supplies these system aliases in paths returned by directory pickers.
  const systemAlias =
    process.platform === "darwin" && /^\/(tmp|var|etc)(\/|$)/.test(expected)
      ? "/private" + expected
      : expected
  if (relative(systemAlias, canonical) || lstatSync(expected).isSymbolicLink())
    throw new Error("需求工作目录不可包含符号链接")
  return canonical
}

export function designWorkspaceIsInside(root: string, workspace: string): boolean {
  // Resolve the existing ancestor as well, for legacy rows with missing descendants.
  function canonicalize(path: string): string {
    try {
      return realpathSync(path)
    } catch {
      const parent = dirname(path)
      return parent === path ? path : join(canonicalize(parent), basename(path))
    }
  }
  function inside(parent: string, directory: string): boolean {
    const child = relative(parent, directory)
    return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep)
  }
  return (
    inside(root, workspace) || inside(canonicalize(resolve(root)), canonicalize(resolve(workspace)))
  )
}

type WorkspaceReservation = {
  id: string
  workspacePath: string
  parent: string
  timeout: NodeJS.Timeout
}

export class DesignSessionWorkspaces {
  private readonly reservations = new Map<number, Map<string, WorkspaceReservation>>()
  private readonly pendingBindings = new Set<{ workspace: string }>()
  private readonly deletingRoots = new Set<string>()
  private readonly allocations = new Map<string, { ino: number; dev: number } | null>()

  constructor(private readonly root: string) {}

  parent(path?: string): string {
    if (path === undefined) {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      const root = resolve(this.root)
      const expected = join(realpathSync(dirname(root)), basename(root))
      if (canonicalDesignDirectory(root) !== expected) throw new Error("默认设计目录不能是链接")
      return expected
    }
    return canonicalDesignDirectory(path)
  }

  allocate(id: string, parentPath?: string): string {
    if (!DESIGN_SESSION_ID.test(id)) throw new Error("设计会话 ID 无效")
    const target = join(this.parent(parentPath), id)
    this.assertNotDeleting(target)
    if (this.allocations.has(target)) throw new Error("设计工作目录正在准备")
    try {
      mkdirSync(target, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const existing = this.assertAllocated(target)
      if (readdirSync(existing).length !== 0)
        throw new Error("设计工作目录已存在且非空，请选择其他存放位置")
      this.allocations.set(existing, null)
      return existing
    }
    const workspace = this.assertAllocated(target)
    const { ino, dev } = lstatSync(workspace)
    this.allocations.set(workspace, { ino, dev })
    return workspace
  }

  assertAllocated(target: string): string {
    if (canonicalDesignDirectory(target) !== target || lstatSync(target).isSymbolicLink())
      throw new Error("设计工作目录已被替换")
    return target
  }

  assertArtifactDirectories(workspace: string, id: string, requireVacant = false): boolean {
    if (!DESIGN_SESSION_ID.test(id)) throw new Error("设计会话 ID 无效")
    const root = join(workspace, ".cmb-design")
    const directories = [root, join(root, id), join(root, id + "_design-main")]
    let hasArtifacts = false
    for (const directory of directories) {
      const entry = lstatSync(directory, { throwIfNoEntry: false })
      if (!entry) continue
      if (!entry.isDirectory() || entry.isSymbolicLink())
        throw new Error("设计产物目录不可包含链接或文件")
      if (directory === root) continue
      if (requireVacant) throw new Error("需求工作目录已存在该设计的产物，请检查后重试")
      hasArtifacts ||= readdirSync(directory).length > 0
    }
    return hasArtifacts
  }

  private assertNotDeleting(workspace: string): void {
    if ([...this.deletingRoots].some((root) => designWorkspaceIsInside(root, workspace)))
      throw new Error("需求工作目录正在删除")
  }

  beginBinding(workspace: string): () => void {
    this.assertNotDeleting(workspace)
    if (this.allocations.has(workspace)) throw new Error("设计工作目录正在准备")
    const binding = { workspace }
    this.pendingBindings.add(binding)
    return () => {
      this.pendingBindings.delete(binding)
    }
  }

  beginRequirementDeletion(root: string, sessionWorkspaces: Iterable<string>): () => void {
    this.assertNotDeleting(root)
    if ([...this.deletingRoots].some((other) => designWorkspaceIsInside(root, other)))
      throw new Error("需求工作目录正在删除")
    const occupied = [
      ...sessionWorkspaces,
      ...this.allocations.keys(),
      ...Array.from(this.pendingBindings, ({ workspace }) => workspace)
    ]
    if (occupied.some((workspace) => designWorkspaceIsInside(root, workspace)))
      throw new Error("需求工作目录仍被设计使用，请先迁出或删除关联设计")
    this.deletingRoots.add(root)
    return () => {
      this.deletingRoots.delete(root)
    }
  }

  reserve(owner: number, requestId: string, parentPath?: string): WorkspaceReservation {
    if (typeof requestId !== "string" || !/^[\w-]{1,128}$/.test(requestId))
      throw new Error("无效的设计导入请求")
    const parent = this.parent(parentPath)
    const active = this.reservations.get(owner) ?? new Map<string, WorkspaceReservation>()
    const prior = active.get(requestId)
    if (prior) {
      if (prior.parent !== parent) throw new Error("导入任务工作目录已切换")
      this.assertAllocated(prior.workspacePath)
      return prior
    }
    if (active.size >= 32) throw new Error("请先结束已有的设计导入任务")
    const id = "ds_" + randomUUID().replaceAll("-", "")
    const workspacePath = this.allocate(id, parent)
    const timeout = setTimeout(() => this.release(owner, requestId), 30 * 60_000)
    timeout.unref()
    const reservation = { id, parent, workspacePath, timeout }
    active.set(requestId, reservation)
    this.reservations.set(owner, active)
    return reservation
  }

  get(owner: number, requestId: string): WorkspaceReservation | undefined {
    const reservation = this.reservations.get(owner)?.get(requestId)
    if (reservation) this.assertAllocated(reservation.workspacePath)
    return reservation
  }

  // The package stage now owns expiry and waits for in-flight copies before releasing this directory.
  holdReservation(owner: number, requestId: string, workspace: string): string {
    const reservation = this.get(owner, requestId)
    if (!reservation || reservation.workspacePath !== workspace)
      throw new Error("导入任务工作目录已切换")
    clearTimeout(reservation.timeout)
    return reservation.parent
  }

  release(owner: number, requestId: string, committed = false): void {
    const active = this.reservations.get(owner)
    const reservation = active?.get(requestId)
    if (!active || !reservation) return
    clearTimeout(reservation.timeout)
    active.delete(requestId)
    if (!active.size) this.reservations.delete(owner)
    if (committed) this.commitAllocation(reservation.workspacePath)
    else this.discardEmpty(reservation.workspacePath)
  }

  releaseOwner(owner: number): void {
    for (const key of this.reservations.get(owner)?.keys() ?? []) this.release(owner, key)
  }

  commitAllocation(workspace: string): void {
    this.allocations.delete(workspace)
  }

  discardEmpty(workspace: string): void {
    const allocation = this.allocations.get(workspace)
    this.allocations.delete(workspace)
    if (!allocation) return
    try {
      const root = this.assertAllocated(workspace)
      const { ino, dev } = lstatSync(root)
      if (ino !== allocation.ino || dev !== allocation.dev) return
      const staging = join(root, ".cmb-design")
      try {
        rmdirSync(staging)
      } catch {
        /* Missing, retained, or still in use. */
      }
      rmdirSync(root)
    } catch {
      /* Preserve files and let the owning importer clean its staged data. */
    }
  }

  resolveSession(snapshot: DesignSessionSnapshot, expectedRevision?: number): string {
    if (expectedRevision !== undefined && (snapshot.workspaceRevision ?? 0) !== expectedRevision)
      throw new Error("设计工作目录已切换，请重试")
    if (snapshot.workspacePolicyVersion !== DESIGN_WORKSPACE_POLICY_VERSION)
      throw new Error("请先为此设计迁移或重新选择工作目录")
    if (!snapshot.workspacePath) throw new Error("设计工作目录不可用，请重新选择")
    const workspace = this.assertAllocated(snapshot.workspacePath)
    if (
      DESIGN_SESSION_ID.test(snapshot.id) &&
      snapshot.id.length <= 108 &&
      !snapshot.id.endsWith("_")
    )
      this.assertArtifactDirectories(workspace, snapshot.id)
    return workspace
  }
}

/** Probe exact, session-owned legacy paths. Never use the current Chat workspace. */
export function probeLegacyDesignWorkspace(
  id: string,
  workspacePath: string | null | undefined,
  artifactPath: string | null | undefined,
  legacyRoot: string
): string | null {
  if (!/^ds_[a-zA-Z0-9_-]{1,128}$/.test(id)) return null
  const artifactDirectory = id + "_design-main"
  const roots = [workspacePath]
  if (artifactPath && isAbsolute(artifactPath)) {
    for (
      let directory = dirname(artifactPath);
      directory !== dirname(directory);
      directory = dirname(directory)
    ) {
      if (
        basename(directory) === artifactDirectory &&
        basename(dirname(directory)) === ".cmb-design"
      ) {
        roots.push(dirname(dirname(directory)))
        break
      }
    }
  }
  roots.push(legacyRoot)
  for (const candidate of roots) {
    if (!candidate) continue
    try {
      const root = canonicalDesignDirectory(candidate)
      const artifacts = join(root, ".cmb-design", artifactDirectory)
      if (
        canonicalDesignDirectory(artifacts) === artifacts &&
        ["index.html", "artifact.json", "packages"].some((entry) =>
          existsSync(join(artifacts, entry))
        )
      )
        return root
    } catch {
      /* Probe the next known location. */
    }
  }
  return null
}
