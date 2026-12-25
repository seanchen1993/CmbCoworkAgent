import { join, resolve } from "node:path"
import { loadAttachmentSkills } from "../agent/attachment-skills"
import { LocalSandbox } from "../agent/local-sandbox"
import { SkillLifecycleRegistry } from "../agent/skill-lifecycle/registry"
import { createSkillUseTracker } from "../agent/skill-lifecycle/tracker"
import {
  getSkillsDir,
  getSkillsSources,
  getEnabledHooks,
  type DisabledSkillRuntimePolicy
} from "../storage"

export async function fileSkills(policy: DisabledSkillRuntimePolicy, signal: AbortSignal) {
  const builtin = getSkillsDir()
  const names = [
    "attachment-documents",
    "attachment-spreadsheets",
    "attachment-presentations",
    "attachment-pdf"
  ]
  const roots = names.map((name) => join(builtin, name))
  const backend = new LocalSandbox({
    rootDir: builtin,
    abortSignal: signal,
    stopPendingHooksOnAbort: true,
    hooks: getEnabledHooks(),
    skillUseTracker: createSkillUseTracker(),
    skillLifecycleRegistry: new SkillLifecycleRegistry([builtin]),
    validateFileRead: (path) =>
      roots.some((root) => resolve(root, "SKILL.md") === resolve(path))
        ? undefined
        : "仅可读取内置文件指南"
  })
  backend.setHiddenSkillDirs([...policy.disabledSkillDirs])
  backend.setAllowedSkillNames(names)
  return loadAttachmentSkills(
    [],
    backend,
    builtin,
    policy.denyAllStandaloneSkills ? [] : getSkillsSources(),
    roots
  )
}
