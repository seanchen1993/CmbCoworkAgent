import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"

/** Use the current shell utilities and theme tokens even before a production build. */
export async function designBrowserStyles(): Promise<string> {
  const base = resolve("src/renderer/src")
  const compiler = await compile(readFileSync(resolve(base, "index.css"), "utf8"), {
    base,
    onDependency: () => {}
  })
  return compiler.build(
    new Scanner({ sources: [{ base, pattern: "**/*.{ts,tsx}", negated: false }] }).scan()
  )
}
