import { stat } from "node:fs/promises"
import { basename, dirname, join, resolve, win32 } from "node:path"
import { fileURLToPath } from "node:url"

const FAKE_FILE_FILL = /^(\s*)await\s+(.+)\.fill\(\s*(['"])([a-z]:\\\\fakepath\\\\[^'"]+)\3\s*\);\s*$/iu

async function existingFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile() } catch { return false }
}

function recordedFilePageDirectory(script: string): string | undefined {
  const match = /await\s+page\.goto\(\s*(['"])(file:\/\/[^'"]+)\1/u.exec(script)
  if (!match) return undefined
  try { return dirname(fileURLToPath(match[2]!)) } catch { return undefined }
}

export async function resolveRecordedFileUploads(
  script: string,
  options: { pageUrl?: string; workspacePath?: string | null }
): Promise<string> {
  const recordedDirectory = recordedFilePageDirectory(script)
  let currentDirectory: string | undefined
  try {
    if (options.pageUrl?.startsWith("file://")) currentDirectory = dirname(fileURLToPath(options.pageUrl))
  } catch { /* Ignore invalid page URLs. */ }

  const lines = await Promise.all(script.split(/\r?\n/u).map(async (line) => {
    const match = FAKE_FILE_FILL.exec(line)
    if (!match) return line
    const fileName = basename(win32.basename(match[4]!.replace(/\\\\/gu, "\\")))
    if (!fileName || fileName === "." || fileName === "..") return line
    const directories = [recordedDirectory, currentDirectory, options.workspacePath?.trim()]
    for (const directory of directories) {
      if (!directory) continue
      const candidate = resolve(join(directory, fileName))
      if (await existingFile(candidate)) return `${match[1]}await ${match[2]}.setInputFiles(${JSON.stringify(candidate)});`
    }
    return line
  }))
  return lines.join("\n")
}

/** Compatibility for recorder output that cannot be replayed as a direct locator action. */
export function adaptRecordedScriptForPlayback(script: string): string {
  return script.split(/\r?\n/u).map((line) => {
    const trimmed = line.trim()
    const indent = line.slice(0, line.length - line.trimStart().length)

    // The browser only exposes a display filename; the user can restore it to the workspace.
    const upload = FAKE_FILE_FILL.exec(line)
    if (upload) {
      const fileName = basename(win32.basename(upload[4]!.replace(/\\\\/gu, "\\")))
      const message = `无法回放上传文件“${fileName}”：录制时未保存原始文件地址。请将该文件直接放在当前工作区的根目录，不要放在子文件夹中；保持文件名不变后重新回放。`
      return `${indent}throw new Error(${JSON.stringify(message)});`
    }

    const choice = /^await\s+(page(?:\.\w+\([^;]*?\)|\.locator\([^;]*?\))+?)\.(click|check|uncheck)\(\);$/u.exec(trimmed)
    if (!choice) return line
    const locator = choice[1]!
    const isChoice = /\.getByRole\(\s*['"](?:radio|checkbox)['"]/u.test(locator)
      || /\.locator\(\s*['"]input(?:\[|\.)/u.test(locator)
    if (!isChoice) return line
    const hiddenChoice = /\.getByRole\(\s*['"](?:radio|checkbox)['"]/u.test(locator)
      ? `!await ${locator}.isVisible()`
      : `!await ${locator}.isVisible() && ['radio', 'checkbox'].includes(await ${locator}.getAttribute('type') || '')`
    return `${indent}await (${hiddenChoice} ? ${locator}.locator('xpath=ancestor::label[1]') : ${locator}).${choice[2]}();`
  }).join("\n")
}
