import { LocalSandbox } from "./local-sandbox"
import { SkillLifecycleRegistry } from "./skill-lifecycle/registry"
import { createSkillUseTracker } from "./skill-lifecycle/tracker"
import { join, resolve } from "node:path"
import { expect, it, vi } from "vitest"
import { loadAttachmentSkills as activate } from "./attachment-skills"

async function loadAttachmentSkills(...args: Parameters<typeof activate>) {
  return (await activate(...args)).text
}

const builtin = resolve("skills")
const file = (name: string) => ({ name, position: 1, imageCount: 0, unscanned: true as const })
const registry = new SkillLifecycleRegistry([builtin])
function setup() {
  const tracker = createSkillUseTracker()
  const backend = new LocalSandbox({
    rootDir: builtin,
    windowsSandbox: "none",
    skillUseTracker: tracker,
    skillLifecycleRegistry: registry
  })
  vi.spyOn(backend, "read")
  return { tracker, backend }
}

it("loads each selected built-in once via the current skill backend", async () => {
  const { tracker, backend } = setup()
  const files = ["A.XLSX", "B.xlsb", "C.csv", "D.docx", "E.PDF", "F.pptx"].map(file)
  const guides = await loadAttachmentSkills(files, backend, builtin, [builtin])
  expect(backend.read).toHaveBeenCalledTimes(4)
  expect(tracker.getUsedSkillNames()).toEqual([
    "attachment-spreadsheets",
    "attachment-documents",
    "attachment-pdf",
    "attachment-presentations"
  ])
  expect(tracker.getPendingPostSkillUses().every((skill) => skill.trigger === "read_file")).toBe(
    true
  )
  for (const label of ["Excel 和 CSV", "Word", "PDF", "PPT"])
    expect(guides.split("# " + label + " 附件核对")).toHaveLength(2)
  expect(guides).toContain("pagesWithText=0")
  expect(guides).toContain("wordImages")
  expect(guides).toContain("formatCounts")
  expect(guides).toContain("textOnly")
  expect(guides).not.toMatch(/SKILL\.md|A\.XLSX|---/)
  const book = join(builtin, "attachment-spreadsheets")
  const filtered = await loadAttachmentSkills(files, backend, builtin, [builtin], [book])
  expect(filtered).toContain("批量查询")
  expect(filtered).not.toContain("Word")
  expect(filtered).not.toContain("pagesWithText=0")
  expect(tracker.getPendingPostSkillUses()).toHaveLength(4)
})

it("does not bypass disabled skills, Bot allowlists or an unavailable document tool", async () => {
  const { tracker, backend } = setup()
  const files = [file("a.pdf")]
  expect(await loadAttachmentSkills(files, backend, builtin, [], undefined)).toBe("")
  expect(await loadAttachmentSkills(files, backend, builtin, [builtin], [])).toBe("")
  const old = [
    { ...file("a.pdf"), unscanned: undefined },
    { ...file("a.docx.exe"), unscanned: undefined },
    { ...file("a.txt"), unscanned: undefined }
  ]
  expect(await loadAttachmentSkills(old, backend, builtin, [builtin])).toBe("")
  expect(backend.read).not.toHaveBeenCalled()
  backend.setAllowedSkillNames(["attachment-documents"])
  expect(await loadAttachmentSkills(files, backend, builtin, [builtin])).toBe("")
  backend.setAllowedSkillNames(undefined)
  backend.setHiddenSkillDirs([join(builtin, "attachment-pdf")])
  expect(await loadAttachmentSkills(files, backend, builtin, [builtin])).toBe("")
  expect(tracker.getUsedSkillNames()).toEqual([])
})

it("honors PreSkillUse denials and propagates cancellation", async () => {
  const tracker = createSkillUseTracker()
  const backend = new LocalSandbox({
    rootDir: builtin,
    windowsSandbox: "none",
    skillLifecycleRegistry: registry,
    skillUseTracker: tracker,
    hooks: [
      {
        id: "block",
        type: "command",
        matcher: "attachment-pdf",
        event: "PreSkillUse",
        command: 'node -e "process.exit(2)"',
        enabled: true,
        timeout: 5000,
        createdAt: "",
        updatedAt: ""
      }
    ]
  })
  const files = [file("a.pdf")]
  expect(await loadAttachmentSkills(files, backend, builtin, [builtin])).toBe("")
  expect(tracker.getUsedSkillNames()).toEqual([])
  vi.spyOn(backend, "read").mockRejectedValueOnce(new Error("aborted"))
  await expect(loadAttachmentSkills(files, backend, builtin, [builtin])).rejects.toThrow("aborted")
})

it("only activates a registered skill matching the pinned name and path", async () => {
  const { tracker, backend } = setup()
  const path = join(builtin, "attachment-pdf", "SKILL.md")
  expect(
    await backend.read(path, 0, undefined, {
      expectedSkillName: "attachment-documents"
    })
  ).toContain("unavailable")
  backend.setSkillLifecycleRegistry(undefined)
  expect(await loadAttachmentSkills([file("a.pdf")], backend, builtin, [builtin])).toBe("")
  expect(tracker.getUsedSkillNames()).toEqual([])
})

it("uses one short format guide regardless of filenames or tasks", async () => {
  const { backend } = setup()
  const files = [file("../../visual.xls"), file("sample.csv")]
  const guide = await loadAttachmentSkills(files, backend, builtin, [builtin])
  expect(backend.read).toHaveBeenCalledTimes(1)
  expect(guide).toContain("按问题选择")
  expect(guide).not.toContain("优先批量")
  expect(guide).not.toMatch(/掩码|mask|glob|execute|JSON|本技能已载入/)
})

it("selects data, picture and unknown file guides without treating suffixes as paths", async () => {
  const { backend } = setup()
  const text = await loadAttachmentSkills(
    ["RAW.JSONL", "r.py", "a.SVG", "a.EMF", "docx.exe", "a.zip", "README"].map(file),
    backend,
    builtin,
    [builtin]
  )
  expect(backend.read).toHaveBeenCalledTimes(3)
  expect(text).toContain("文本、代码")
  expect(text).toContain("图像与矢量")
  expect(text).toContain("其他文件与容器")
  expect(text).not.toContain("Word 附件")
})

it("announces a successfully read guide once even across repeat calls", async () => {
  const { backend } = setup()
  const inputs = [file("example.pdf")]
  const guide = await activate(inputs, backend, builtin, [builtin])
  expect(guide.takeNotice?.()).toContain("attachment-pdf/SKILL.md")
  await guide.load(inputs)
  expect(guide.takeNotice?.()).toBe("")
})

it("leaves other skills available through normal read_file after automatic activation", async () => {
  const { tracker, backend } = setup()
  const guide = await activate([file("a.docx")], backend, builtin, [builtin])
  expect(guide.text).not.toContain("图像与矢量文件核对")
  const extra = await backend.read(join(builtin, "attachment-images", "SKILL.md"), 0)
  expect(extra).toContain("图像与矢量文件核对")
  expect(tracker.getUsedSkillNames()).toEqual(["attachment-documents", "attachment-images"])
  expect(guide.takeNotice?.()).toBe("\n已读取技能 attachment-documents/SKILL.md")
})
