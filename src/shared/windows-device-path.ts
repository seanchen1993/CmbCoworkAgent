import { win32 } from "node:path"

/** A DOS device name can occupy any file or directory component, even with an extension. */
export function findWindowsReservedName(filePath: string, only?: string): string | undefined {
  const windowsPath = filePath.replace(/\//g, "\\")
  // Parse the underlying drive or UNC root, not the extended namespace prefix.
  const path = windowsPath.replace(/^\\\\[?.]\\UNC\\/i, "\\\\").replace(/^\\\\[?.]\\/, "")
  const relative = path.slice(win32.parse(path).root.length)
  for (const component of relative.split("\\")) {
    const stem = component.split(/[.:]/, 1)[0].replace(/ +$/, "").toUpperCase()
    if ((!only || stem === only) && /^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])$/.test(stem)) {
      return stem
    }
  }
  return undefined
}
