import spriteUrl from "@/assets/compact-file-icons.svg?url"
import page0 from "@/assets/compact-file-icons/bun.svg?url"
import page1 from "@/assets/compact-file-icons/dotjs.svg?url"
import page2 from "@/assets/compact-file-icons/folder-bower.svg?url"
import page3 from "@/assets/compact-file-icons/folder-drizzle-open.svg?url"
import page4 from "@/assets/compact-file-icons/folder-home.svg?url"
import page5 from "@/assets/compact-file-icons/folder-mail.svg?url"
import page6 from "@/assets/compact-file-icons/folder-pytorch-open.svg?url"
import page7 from "@/assets/compact-file-icons/folder-svelte-open.svg?url"
import page8 from "@/assets/compact-file-icons/gcp.svg?url"
import page9 from "@/assets/compact-file-icons/huff.svg?url"
import page10 from "@/assets/compact-file-icons/markdownlint.svg?url"
import page11 from "@/assets/compact-file-icons/openapi_light.svg?url"
import page12 from "@/assets/compact-file-icons/redux-selector.svg?url"
import page13 from "@/assets/compact-file-icons/stan.svg?url"
import page14 from "@/assets/compact-file-icons/tune.svg?url"
import page15 from "@/assets/compact-file-icons/zip.svg?url"

import cabalIcon from "@/assets/compact-original-icons/cabal.svg?url&no-inline"
import dinophpIcon from "@/assets/compact-original-icons/dinophp.svg?url&no-inline"
import fuseboxIcon from "@/assets/compact-original-icons/fusebox.svg?url&no-inline"
import goGopherIcon from "@/assets/compact-original-icons/go_gopher.svg?url&no-inline"
import mathematicaIcon from "@/assets/compact-original-icons/mathematica.svg?url&no-inline"
import racketIcon from "@/assets/compact-original-icons/racket.svg?url&no-inline"
import stylelintIcon from "@/assets/compact-original-icons/stylelint.svg?url&no-inline"
import stylelintLightIcon from "@/assets/compact-original-icons/stylelint_light.svg?url&no-inline"
import watchmanIcon from "@/assets/compact-original-icons/watchman.svg?url&no-inline"
import werfIcon from "@/assets/compact-original-icons/werf.svg?url&no-inline"

const fileNames = new Map<string, string>([
  [".editorconfig", "editorconfig"],
  [".env", "settings"],
  [".gitattributes", "git"],
  [".gitignore", "git"],
  [".npmrc", "npm"],
  [".nvmrc", "nodejs_alt"],
  [".prettierrc", "prettier"],
  [".yarnrc", "yarn"],
  ["babel.config", "babel"],
  ["bun", "lock"],
  ["bun.lock", "lock"],
  ["cargo", "rust"],
  ["cargo.lock", "lock"],
  ["dockerfile", "docker"],
  ["eslint", "eslint"],
  ["eslint.config", "eslint"],
  ["gemfile", "gemfile"],
  ["jest", "jest"],
  ["jest.config", "jest"],
  ["makefile", "makefile"],
  ["package-lock", "lock"],
  ["pnpm-lock", "lock"],
  ["readme", "readme"],
  ["tsconfig", "tsconfig"],
  ["vitest", "vitest"],
  ["vitest.config", "vitest"],
  ["yarn", "yarn"]
])

const extensions = new Map<string, string>([
  ["backup", "document"],
  ["bash", "console"],
  ["cjs", "javascript"],
  ["cts", "typescript"],
  ["css", "css"],
  ["doc", "word"],
  ["docx", "word"],
  ["go", "go"],
  ["html", "html"],
  ["java", "java"],
  ["jpeg", "image"],
  ["jpg", "image"],
  ["js", "javascript"],
  ["jsx", "react"],
  ["json", "json"],
  ["jsonl", "json"],
  ["mjs", "javascript"],
  ["md", "markdown"],
  ["m4a", "audio"],
  ["m4v", "video"],
  ["flac", "audio"],
  ["mov", "video"],
  ["mp3", "audio"],
  ["mp4", "video"],
  ["ogg", "audio"],
  ["opus", "audio"],
  ["mts", "typescript"],
  ["pdf", "pdf"],
  ["php", "php"],
  ["png", "image"],
  ["pptx", "powerpoint"],
  ["py", "python"],
  ["responses", "json"],
  ["rs", "rust"],
  ["sb", "storybook"],
  ["sql", "database"],
  ["sh", "console"],
  ["snap", "snapcraft"],
  ["svg", "svg"],
  ["toml", "toml"],
  ["ts", "typescript"],
  ["tsx", "react_ts"],
  ["txt", "document"],
  ["wav", "audio"],
  ["weba", "audio"],
  ["webm", "video"],
  ["xlsx", "table"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
  ["zsh", "console"]
])

const commonIcons = new Set([
  ...fileNames.values(),
  ...extensions.values(),
  "c",
  "h",
  "cpp",
  "hpp",
  "swift",
  "vue",
  "svelte",
  "less",
  "graphql",
  "lua",
  "dart",
  "xml",
  "r",
  "scala",
  "proto",
  "zig"
])

// Each page shows its fallback document when the named SVG is absent. Keeping
// only the upper bounds avoids an eager index or a missing-file request per extension.
const iconPages: readonly (readonly [string, string])[] = [
  ["bun", page0],
  ["dotjs", page1],
  ["folder-bower", page2],
  ["folder-drizzle-open", page3],
  ["folder-home", page4],
  ["folder-mail", page5],
  ["folder-pytorch-open", page6],
  ["folder-svelte-open", page7],
  ["gcp", page8],
  ["huff", page9],
  ["markdownlint", page10],
  ["openapi_light", page11],
  ["redux-selector", page12],
  ["stan", page13],
  ["tune", page14],
  ["zip", page15]
]

function iconFor(path: string, windowsPaths: boolean) {
  const leaf = (path.split(windowsPaths ? /[/\\]/ : "/").at(-1) ?? "").toLowerCase()
  let stem = leaf
  while (stem) {
    const alias = fileNames.get(stem)
    if (alias) return alias
    const dot = stem.lastIndexOf(".")
    if (dot < 0) break
    stem = stem.slice(0, dot)
  }
  const dot = leaf.lastIndexOf(".")
  const ext = dot < 0 ? "" : leaf.slice(dot + 1)
  return extensions.get(ext) ?? (ext || "document")
}

// Keep artwork with intrinsic viewport differences in its original SVG document.
const originalIcons: ReadonlyMap<string, string> = new Map([
  ["cabal", cabalIcon],
  ["dinophp", dinophpIcon],
  ["fusebox", fuseboxIcon],
  ["go_gopher", goGopherIcon],
  ["mathematica", mathematicaIcon],
  ["racket", racketIcon],
  ["stylelint", stylelintIcon],
  ["stylelint_light", stylelintLightIcon],
  ["watchman", watchmanIcon],
  ["werf", werfIcon]
])

function iconUrl(path: string, windowsPaths: boolean) {
  const name = iconFor(path, windowsPaths)
  const original = originalIcons.get(name)
  if (original) return original
  if (commonIcons.has(name)) return spriteUrl + "#" + name
  if (/^[a-z0-9_-]+$/.test(name)) {
    const page = iconPages.find(([lastName]) => name <= lastName)
    if (page) return page[1] + "#i-" + name
  }
  return spriteUrl + "#document"
}

export function CompactFileIcon({ path, windowsPaths = true }: { path: string; windowsPaths?: boolean }) {
  return (
    <img
      className="compact-file-icon"
      alt=""
      draggable={false}
      width={16}
      height={16}
      src={iconUrl(path, windowsPaths)}
    />
  )
}
