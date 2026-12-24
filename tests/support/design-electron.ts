import { build } from "esbuild"

export function designElectronEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[0] !== "ELECTRON_RUN_AS_NODE" && entry[1] !== undefined
    )
  )
}

// Use the checkout's IPC contract even when out/preload predates the renderer changes.
export async function buildDesignPreload(outfile: string, bridge = "") {
  await build({
    entryPoints: ["src/preload/index.ts"],
    outfile,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    external: ["electron"],
    footer: { js: bridge }
  })
}
