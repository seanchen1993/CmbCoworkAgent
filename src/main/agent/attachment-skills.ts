import { lstat } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { InlineDocuments } from "../desktop-reader/inline"
import { parseSkillFrontmatter } from "../skills/frontmatter"
import type { LocalSandbox } from "./local-sandbox"

// Resolve only fixed, permission-checked guides. Never construct a path from a format.
const formats = [
  ["attachment-spreadsheets", /\.(?:xls[xmb]?|csv|tsv)$/i],
  ["attachment-documents", /\.(?:doc[xm]?|rtf)$/i],
  ["attachment-pdf", /\.pdf$/i],
  ["attachment-presentations", /\.pp[ts][xm]?$/i],
  ["attachment-images", /\.(?:png|jpe?g|webp|gif|bmp|tiff?|ico|svg|emf|wmf|heic|avif|psd)$/i],
  [
    "attachment-text",
    /\.(?:txt|md|markdown|html?|xml|jsonl?|ndjson|ya?ml|log|ini|conf|properties|toml|css|sql|py|[cm]?[jt]sx?|vue|java|c|cpp|h|cs|go|rs|sh|ps1|php|rb|kt|swift|env)$/i
  ]
] as const

const fallback = "attachment-other"
export const attachmentSkillNames = [...formats.map(([name]) => name), fallback]
export function attachmentSkillFor(filename: string) {
  return formats.find(([, pattern]) => pattern.test(filename))?.[0] ?? fallback
}

export interface AttachmentSkills {
  takeNotice?(): string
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
  const activated: string[] = []
  const skills: AttachmentSkills = {
    takeNotice: () => activated.splice(0).map(name => "\n已读取技能 " + name + "/SKILL.md").join(""),
    text: "",
    async load(files) {
      if (!sources.includes(builtin)) return
      const requested = new Set<string>(
        files.filter((file) => file.unscanned).map((file) => attachmentSkillFor(file.name))
      )
      for (const name of attachmentSkillNames) {
        if (!requested.has(name)) continue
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
    activated.push(name)
    onActivated?.({ name, path })
  }
  await skills.load(initial)
  return skills
}
