import path from "node:path"
import type { DesignGroupRoute } from "../../../shared/design-group-route"
import type { DesignGroupDeliverable } from "../../../shared/design-group-export"
import { validateOfflineLayout, validateNoExternalResources, validateLocalDependencies, validateScreenPurity, validateKeptPages } from "./group-package-validator"
import { rollbackStage, type PrivateGroupStage } from "./group-package-staging"

export interface GroupPackageCommitStore {
  commitGroupPackage(input: { groupId: string; sessions: Array<{ id: string }>; routes: DesignGroupRoute[]; deliverables: DesignGroupDeliverable[]; runId: string }): void
}

export interface GroupPackageCommitInput {
  groupId: string
  sessions: Array<{ id: string }>
  routes: DesignGroupRoute[]
  deliverables: DesignGroupDeliverable[]
  runId: string
}

export function commitGroupSessions(input: GroupPackageCommitInput): Array<{ id: string }> { return input.sessions }
export function commitGroupRoutes(input: GroupPackageCommitInput): DesignGroupRoute[] { return input.routes }
export function commitGroupDeliverables(input: GroupPackageCommitInput): DesignGroupDeliverable[] { return input.deliverables }

export function commitGroupPackage(store: GroupPackageCommitStore, input: GroupPackageCommitInput): void {
  if (!input.groupId || !input.runId) throw new Error("分组包提交参数无效")
  store.commitGroupPackage({
    groupId: input.groupId,
    runId: input.runId,
    sessions: commitGroupSessions(input),
    routes: commitGroupRoutes(input),
    deliverables: commitGroupDeliverables(input)
  })
}

export function rollbackGroupPackage(cleanup: () => void): void { cleanup() }

export interface StagedGroupPackageCommitInput extends GroupPackageCommitInput {
  stage: PrivateGroupStage
  cleanupStage?: boolean
  validateBrowserPage?: (filePath: string, route: DesignGroupRoute) => Promise<void>
  screenPurityPolicy?: "strict" | "allow-guide-content"
  /** Install validated files into their session packages immediately before the DB transaction. */
  installPage?: (page: { filePath: string; route: DesignGroupRoute }) => Promise<void> | void
  /** Undo filesystem/session work when installation or the DB transaction fails. */
  rollbackInstalled?: () => Promise<void> | void
}

/** Runs every host-side gate before the store's single SQLite transaction. */
export async function commitStagedGroupPackage(
  store: GroupPackageCommitStore,
  input: StagedGroupPackageCommitInput
): Promise<void> {
  let installed = false
  try {
    const checks = [
      validateOfflineLayout(input.stage.root, input.routes),
      validateNoExternalResources(input.stage.root, input.routes),
      validateLocalDependencies(input.stage.root, input.routes),
      validateScreenPurity(input.stage.root, input.routes, input.screenPurityPolicy)
    ]
    const staticErrors = checks.flatMap((check) => check.errors)
    if (staticErrors.length) throw new Error(staticErrors.join("；"))
    if (input.validateBrowserPage) {
      const browser = await validateKeptPages(input.stage.root, input.routes, input.validateBrowserPage, 1)
      if (!browser.valid) throw new Error(browser.errors.join("；"))
    }
    if (input.installPage) {
      installed = true
      for (const route of input.routes) {
        await input.installPage({
          filePath: path.resolve(input.stage.root, route.routePath),
          route
        })
      }
    }
    commitGroupPackage(store, input)
    installed = false
  } finally {
    if (installed) await input.rollbackInstalled?.()
    if (input.cleanupStage !== false) await rollbackStage(input.stage)
  }
}

