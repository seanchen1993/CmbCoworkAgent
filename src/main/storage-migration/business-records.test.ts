import { join, relative } from "node:path"
import { tmpdir } from "node:os"
import { describe, expect, it } from "vitest"
import { convertBotSchedule, convertHarnessProjects, threadTextReferencesKnown } from "./business-records"

describe("operational references inside business records", () => {
  const source = join(tmpdir(), "old-home")
  const target = join(tmpdir(), "new-home")
  const workspace = join(source, "project-workspaces", "demo")
  const text = "Keep the original spelling: " + workspace
  const hasOldRoot = (value: string) =>
    value.replace(/\\+/g, "/").includes(source.replaceAll("\\", "/"))
  const move = (value: string) => join(target, relative(source, value))

  it("recognizes an old data path in the display name of a chat project", () => {
    const root = "C:/old-home"
    const project = { name: "Review " + root + "/notes.txt", code: "test", fromLean: false }
    expect(threadTextReferencesKnown("chatProject", project, value => value.includes(root))).toBe(true)
  })

  it("preserves project text while moving current and historical workspace forms", () => {
    const raw = JSON.stringify({
      version: 1,
      projects: [
        { description: text, workspacePath: workspace, sessionWorkspacePath: workspace },
        { name: text, workspace: { path: workspace } }
      ]
    })
    expect(convertHarnessProjects(raw, source, { hasOldRoot })).toBe(raw)
    const converted = convertHarnessProjects(raw, source, { hasOldRoot, path: move })
    expect(JSON.parse(converted).projects).toEqual([
      { description: text, workspacePath: move(workspace), sessionWorkspacePath: move(workspace) },
      { name: text, workspace: { path: move(workspace) } }
    ])
  })

  it.each([
    { description: { command: workspace }, workspacePath: workspace },
    { description: text, workspace: { path: workspace, command: workspace } },
    { description: text, workspacePath: workspace, nested: { script: workspace } }
  ])("guards unknown operational fields in projects", (row) => {
    const raw = JSON.stringify({ version: 1, projects: [row] })
    for (const refs of [{ hasOldRoot }, { hasOldRoot, path: move }])
      expect(() => convertHarnessProjects(raw, source, refs)).toThrow("仍包含未识别")
  })

  it("retains the original selection when the skill registry mapper leaves its path external", () => {
    const skill = { name: "external", path: join(source, "personal", "SKILL.md") }
    const raw = JSON.stringify({ name: text, explicitSkill: skill })
    expect(convertBotSchedule(raw, { hasOldRoot, botSkillPath: (path) => path })).toBe(raw)
  })

  it("guards unknown fields even when a schedule also has a known skill and ordinary text", () => {
    const skill = { name: "demo", path: join(source, "skills", "demo", "SKILL.md") }
    for (const extension of [
      { explicitSkill: { ...skill, command: workspace } },
      { nextAction: workspace }
    ]) {
      const raw = JSON.stringify({ name: text, message: text, explicitSkill: skill, ...extension })
      for (const refs of [{ hasOldRoot }, { hasOldRoot, botSkillPath: move }])
        expect(() => convertBotSchedule(raw, refs)).toThrow("bot_schedules.payload")
    }
  })
})
