import { readFileSync } from "node:fs"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"

const source = ts.createSourceFile("RequirementEntryView.tsx", readFileSync(
  "src/renderer/src/components/requirement/RequirementEntryView.tsx", "utf8"
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

function extract(predicate: (node: ts.Node) => boolean): string {
  let result = ""
  function visit(node: ts.Node): void {
    if (predicate(node)) result = node.getText(source)
    if (!result) ts.forEachChild(node, visit)
  }
  visit(source)
  if (!result) throw new Error("未找到草稿会话逻辑")
  return result
}
function evaluate<T>(code: string, bindings: Record<string, unknown>): T {
  const js = ts.transpileModule("const result = " + code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(bindings), js + "\nreturn result")(...Object.values(bindings))
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const flush = async () => { await new Promise(resolve => setTimeout(resolve, 0)) }

const initEffect = extract(node => ts.isArrowFunction(node) &&
  node.body.getText(source).includes('if (screen !== "init" || navigation) return') &&
  node.body.getText(source).includes('void createThread(') &&
  ts.isCallExpression(node.parent) && node.parent.expression.getText(source) === "useEffect")

const skillEffect = extract(node => ts.isArrowFunction(node) &&
  node.body.getText(source).includes("void ensureProductDraftSkill().then") &&
  ts.isCallExpression(node.parent) && node.parent.expression.getText(source) === "useEffect")

function fixture() {
  const skill = deferred<{ name: string }>()
  const creation = deferred<{ thread_id: string }>()
  const createThread = vi.fn(async (_metadata: unknown, options: { selectIf: () => boolean }) => {
    const thread = await creation.promise
    options.selectIf()
    return thread
  })
  const deleteThread = vi.fn(async () => undefined)
  const setDraftSkill = vi.fn()
  const setInitThreadId = vi.fn()
  const setSkillReadyThreadId = vi.fn()
  const setSkillError = vi.fn()
  const initThreadRef = { current: null as unknown }
  const bindings = {
    screen: "init", navigation: null, requirementsLoaded: true,
    initThreadRef, setInitThreadId, setInitError: vi.fn(), setSkillReadyThreadId, setSkillError,
    ensureProductDraftSkill: () => skill.promise, createThread, deleteThread,
    threadContext: { getThreadActions: () => ({ setDraftSkill }), getThreadState: vi.fn(() => ({ draftSkill: null as { name: string } | null })) },
    toast: { error: vi.fn() }, useRequirementProductStore: { getState: () => ({ navigation: null as { target: string } | null }) }
  }
  return { skill, creation, createThread, deleteThread, setDraftSkill, setInitThreadId,
    initThreadRef, bindings, start: () => evaluate<() => () => void>(initEffect, bindings)(),
    prepare: (id: string) => evaluate<() => (() => void) | undefined>(skillEffect, { ...bindings, initThreadId: id })() }
}

describe("product draft initialization lifecycle", () => {
  it("mounts the composer before requirements and remote skill preparation finish", async () => {
    const f = fixture()
    f.bindings.requirementsLoaded = false
    const cleanup = f.start()
    expect(f.createThread).toHaveBeenCalledOnce()
    f.creation.resolve({ thread_id: "draft" })
    await flush()
    expect(f.setInitThreadId).toHaveBeenLastCalledWith("draft")
    const cancelSkill = f.prepare("draft")
    expect(f.bindings.setSkillReadyThreadId).not.toHaveBeenCalled()
    f.skill.resolve({ name: "prd-draft-guide" })
    await flush()
    expect(f.setDraftSkill).toHaveBeenCalledExactlyOnceWith({ name: "prd-draft-guide" })
    expect(f.bindings.setSkillReadyThreadId).toHaveBeenLastCalledWith("draft")
    cancelSkill?.()
    cleanup()
    evaluate<() => void>(initEffect, { ...f.bindings, navigation: { target: "requirement" } })()
    expect(f.createThread).toHaveBeenCalledOnce()
  })
  it("does not overwrite a skill selected while the default guide prepares in the background", async () => {
    const f = fixture()
    const cleanup = f.start()
    f.creation.resolve({ thread_id: "draft" })
    await flush()
    f.bindings.threadContext.getThreadState.mockReturnValue({ draftSkill: { name: "custom" } })
    const cancelSkill = f.prepare("draft")
    f.skill.resolve({ name: "prd-draft-guide" })
    await flush()
    expect(f.setDraftSkill).not.toHaveBeenCalled()
    expect(f.bindings.setSkillReadyThreadId).toHaveBeenLastCalledWith("draft")
    cancelSkill?.()
    cleanup()
  })

  it("deletes a late creation after navigation but preserves a newer initialization", async () => {
    const old = fixture()
    const cleanup = old.start()
    cleanup()
    const newDraft = fixture()
    newDraft.bindings.initThreadRef = old.initThreadRef
    const cleanupNew = newDraft.start()
    old.creation.resolve({ thread_id: "old" })
    newDraft.creation.resolve({ thread_id: "new" })
    await flush()
    expect(old.deleteThread).toHaveBeenCalledExactlyOnceWith("old")
    expect(newDraft.setInitThreadId).toHaveBeenLastCalledWith("new")
    const cancelSkill = newDraft.prepare("new")
    cancelSkill?.()
    cleanupNew()
    newDraft.skill.resolve({ name: "prd-draft-guide" })
    await flush()
    expect(newDraft.setDraftSkill).not.toHaveBeenCalled()
    expect(newDraft.deleteThread).toHaveBeenCalledExactlyOnceWith("new")
  })
  it("cleans up a rejected selection and preserves typed draft on skill failure for retry", async () => {
    const rejected = fixture()
    rejected.bindings.useRequirementProductStore.getState = () => ({ navigation: { target: "requirement" } })
    const cleanupRejected = rejected.start()
    rejected.creation.resolve({ thread_id: "abandoned" })
    await flush()
    expect(rejected.deleteThread).toHaveBeenCalledExactlyOnceWith("abandoned")
    expect(rejected.setInitThreadId).not.toHaveBeenCalledWith("abandoned")
    cleanupRejected()

    const f = fixture()
    const cleanup = f.start()
    f.creation.resolve({ thread_id: "draft" })
    await flush()
    f.setDraftSkill.mockImplementationOnce(() => { throw new Error("技能初始化失败") })
    f.prepare("draft")
    f.skill.resolve({ name: "prd-draft-guide" })
    await flush()
    expect(f.bindings.setSkillError).toHaveBeenLastCalledWith(true)
    expect(f.bindings.setSkillReadyThreadId).not.toHaveBeenCalled()
    expect(f.deleteThread).not.toHaveBeenCalled()
    const cancelSkill = f.prepare("draft")
    await flush()
    expect(f.bindings.setSkillReadyThreadId).toHaveBeenLastCalledWith("draft")
    cancelSkill?.()
    cleanup()
  })

  it("does not reset the already-initializing draft when the business role is selected", () => {
    const code = extract(node => ts.isVariableDeclaration(node) && node.name.getText(source) === "startNewRequirement")
    const expression = code.slice(code.indexOf("=") + 1)
    const setScreen = vi.fn()
    const setInitThreadId = vi.fn()
    evaluate<() => void>(expression, { openCreateOnMount: true, screen: "init", setScreen, setInitThreadId, useCallback: (fn: unknown) => fn })()
    expect(setScreen).not.toHaveBeenCalled()
    expect(setInitThreadId).not.toHaveBeenCalled()
  })
  it("shares concurrent draft preparation and releases the promise for a later draft", async () => {
    const creationSource = readFileSync("src/renderer/src/components/requirement/requirement-creation.ts", "utf8")
    const code = creationSource.slice(creationSource.indexOf("let pendingDraftSkill:"),
      creationSource.indexOf("export async function createRequirementWithSkills"))
    const prepareProductDraftSkill = vi.fn(async () => ({ name: "prd-draft-guide" }))
    const compiled = ts.transpileModule(code.replace("export function", "function"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const ensure = new Function("prepareProductDraftSkill", compiled + "\nreturn ensureProductDraftSkill")(prepareProductDraftSkill)
    const a = ensure()
    const b = ensure()
    expect(a).toBe(b)
    await Promise.all([a, b])
    expect(prepareProductDraftSkill).toHaveBeenCalledOnce()
    await ensure()
    expect(prepareProductDraftSkill).toHaveBeenCalledTimes(2)
  })

})
