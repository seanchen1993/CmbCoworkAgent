import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

vi.mock("electron", () => ({
  app: { getPath: () => tmpdir(), getName: () => "test", getVersion: () => "0" },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  shell: {}
}))

async function openSkills(root: string) {
  vi.stubEnv("CMB_COWORK_AGENT_HOME", root)
  vi.resetModules()
  const storage = await import("../storage")
  expect(storage.getOpenworkDir()).toBe(root)
  const skills = await import("../ipc/skills")
  type Result = { success: boolean; error?: string; backupId?: string }
  type Handler = (event: unknown, argument: unknown) => Promise<Result>
  const handlers = new Map<string, Handler>()
  skills.registerSkillsHandlers({
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler)
  } as never)
  return {
    storage,
    skills,
    invoke: (channel: string, argument: unknown) =>
      handlers.get("skills:" + channel)!(null, argument)
  }
}

it("restores plugin and custom adoptions with the live IPC gates after retiring two roots", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-skill-rollback-")))
  const [source, middle, final] = ["source", "middle", "final"].map((dir) => join(temp, dir))
  const pluginDir = join("plugins", "review-plugin")
  const pluginSkill = join(pluginDir, "tools", "workflow", "review", "SKILL.md")
  const customSkill = join("skills", "custom-track", "SKILL.md")
  const external = join(temp, "external", "SKILL.md")
  const orphan = join("plugins", "unregistered", "skills", "review", "SKILL.md")
  const original = (name: string) => "---\nname: " + name + "\ndescription: test\n---\noriginal"
  const backupPath = (root: string, id: string) =>
    join(root, "skill-backups", "cloud-evolution", id)
  try {
    const old = await openSkills(source)
    for (const [file, name] of [
      [join(source, pluginSkill), "review"],
      [join(source, customSkill), "custom-track"],
      [external, "external"],
      [join(source, orphan), "orphan"]
    ]) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, original(name))
    }
    await writeFile(
      join(source, pluginDir, "plugin.json"),
      JSON.stringify({ name: "review-plugin", skills: ["tools/workflow"] })
    )
    await writeFile(
      join(source, "plugins.json"),
      JSON.stringify([
        { id: "review", name: "review-plugin", path: join(source, pluginDir), enabled: true, origin: "local" }
      ])
    )
    const main = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
    main.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
    main.close()
    const [plugin] = await old.skills.listPluginSkills()
    const updated = original("review") + "\nevolved"
    const adopted = await old.invoke("applyPluginSkillEvolution", {
      skillPath: plugin.path,
      candidateId: "adopted",
      skillName: "review",
      fileName: "SKILL.md",
      buffer: new TextEncoder().encode(updated).buffer
    })
    const saved = await old.invoke("backupForCloudEvolution", {
      skillPath: join(source, customSkill),
      skillName: "custom-track",
      candidateId: "custom"
    })
    expect(adopted.success, adopted.error).toBe(true)
    expect(saved.success, saved.error).toBe(true)
    const pluginId = adopted.backupId!,
      customId = saved.backupId!
    await rm(dirname(join(source, customSkill)), { recursive: true })
    old.storage.setPluginEnabled("review", false)

    for (const [id, path] of [
      ["external", external],
      ["unregistered", join(source, orphan)]
    ]) {
      const fake = backupPath(source, id)
      await cp(backupPath(source, pluginId), fake, { recursive: true })
      const record = {
        backupId: id,
        originalSkillPath: path,
        originalDirName: basename(dirname(path)),
        inPlacePluginSkillDir: dirname(path)
      }
      await writeFile(join(fake, "metadata.json"), JSON.stringify(record))
    }
    const document = join("skill-backups", "cloud-evolution", pluginId, "skill", "request.json")
    const request = JSON.stringify({ inPlacePluginSkillDir: dirname(join(source, pluginSkill)) })
    await writeFile(join(source, document), request)
    for (const [from, to] of [
      [source, middle],
      [middle, final]
    ]) {
      await cp(from, to, { recursive: true })
      await validateDataFiles(from, to, to, await scanStorageTree(from))
      await rename(from, from + "-offline")
    }
    const app = await openSkills(final)
    const metadata = async (id: string) =>
      JSON.parse(await readFile(join(backupPath(final, id), "metadata.json"), "utf8"))
    expect(await metadata(pluginId)).toMatchObject({
      originalSkillPath: join(final, pluginSkill),
      inPlacePluginSkillDir: dirname(join(final, pluginSkill))
    })
    expect(await metadata(customId)).toMatchObject({ originalSkillPath: join(final, customSkill) })
    expect(await readFile(join(final, document), "utf8")).toBe(request)
    expect(await app.invoke("rollbackPluginSkillEvolution", pluginId)).toMatchObject({
      success: false,
      error: expect.stringContaining("已禁用")
    })
    expect(await readFile(join(final, pluginSkill), "utf8")).toBe(updated)
    app.storage.setPluginEnabled("review", true)
    for (const [id, path] of [
      ["external", external],
      ["unregistered", join(source, orphan)]
    ]) {
      expect((await metadata(id)).inPlacePluginSkillDir).toBe(dirname(path))
      expect((await app.invoke("rollbackPluginSkillEvolution", id)).success).toBe(false)
    }
    expect(await readFile(external, "utf8")).toBe(original("external"))
    expect(await readFile(join(final, orphan), "utf8")).toBe(original("orphan"))
    expect(await app.invoke("rollbackPluginSkillEvolution", pluginId)).toMatchObject({
      success: true
    })
    expect(await readFile(join(final, pluginSkill), "utf8")).toBe(original("review"))
    expect(await app.invoke("restoreCloudEvolutionBackup", customId)).toMatchObject({
      success: true
    })
    expect(await readFile(join(final, customSkill), "utf8")).toBe(original("custom-track"))
  } finally {
    vi.unstubAllEnvs()
    await rm(temp, { recursive: true, force: true })
  }
}, 60_000)
