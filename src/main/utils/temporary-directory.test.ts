import { mkdtemp, mkdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { expect, it } from "vitest"
import { createTemporaryDirectory } from "./temporary-directory"

it("creates private scratch directories beneath a 355-character parent using ordinary paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "git-deep-parent-"))
  try {
    let parent = root
    while (parent.length < 355) parent = join(parent, "nested metadata")
    await mkdir(parent, { recursive: true })
    const scratch = await createTemporaryDirectory(parent, "manual-commit-")
    expect(dirname(scratch)).toBe(parent)
    expect(basename(scratch)).toMatch(/^manual-commit-.{6}$/)
    expect((await stat(scratch)).isDirectory()).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
