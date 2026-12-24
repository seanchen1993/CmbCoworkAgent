import { lstat } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { InlineDocuments } from "../desktop-reader/inline"
import { parseSkillFrontmatter } from "../skills/frontmatter"
import type { LocalSandbox } from "./local-sandbox"

// Only route built-in read workflows. Neither a filename nor a model supplies a path.
const formats = [
  ["attachment-spreadsheets", /\.(?:xls[xmb]?|csv|tsv)$/i],
  ["attachment-documents", /\.(?:doc[xm]?|rtf)$/i],
  ["attachment-pdf", /\.pdf$/i],
  ["attachment-presentations", /\.pp[ts][xm]?$/i]
] as const

export interface AttachmentSkills {
  text: string
  load(files: InlineDocuments["files"]): Promise<void>
}

export async function loadAttachmentSkills(
  initial: InlineDocuments["files"],
  backend: Pick<LocalSandbox, "read">,
  builtin: string,
  sources: readonly string[],
  allowedRoots?: readonly string[],
  onActivated?: (skill: { name: string; path: string }) => void
): Promise<AttachmentSkills> {
  const pending = new Map<string, Promise<void>>()
  const skills: AttachmentSkills = {
    text: "",
    async load(files) {
      if (!sources.includes(builtin)) return
      for (const [name, extension] of formats) {
        if (!files.some((file) => file.unscanned && extension.test(file.name))) continue
        // Parallel tool calls for one format must share the same lifecycle and hooks.
        if (!pending.has(name)) pending.set(name, activate(name))
        await pending.get(name)
      }
    }
  }
  async function activate(name: string) {
    const root = join(builtin, name)
    if (allowedRoots && !allowedRoots.some((dir) => resolve(dir) === resolve(root))) return
    const path = join(root, "SKILL.md")
    try {
      if (!(await lstat(root)).isDirectory()) return
      const stat = await lstat(path)
      if (!stat.isFile() || stat.size > 4096) return
    } catch {
      return
    }
    // Use read_file's normal lifecycle, including its turn-scoped hook deduplication.
    // Access denials are text without frontmatter. Cancellation and hook halts propagate.
    const output = await backend.read(path, 0, undefined, {
      expectedSkillName: name,
      maxFormattedContentChars: 8192
    })
    const markdown = output.replace(/^ *\d+\t/gm, "")
    if (Buffer.byteLength(markdown) > 4096) return
    const { frontmatter, body } = parseSkillFrontmatter(markdown)
    if (frontmatter.name !== name || !body.trim()) return
    skills.text += "\n\n" + body.trim()
    onActivated?.({ name, path })
  }
  await skills.load(initial)
  return skills
}
