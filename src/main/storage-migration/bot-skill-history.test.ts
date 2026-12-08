import { createHash } from "node:crypto"
import { cp, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { parseSendBotMessage } from "../../shared/bots/validation"
import { canonicalBotMessageInput } from "../../shared/bots/message-mentions"
import type { ManagedStorageMove } from "../../shared/managed-storage-path"
import { selectedMainBotSkill } from "../agent/bot-skill-dispatch"
import { formatSkillUseBlock } from "../agent/skill-lifecycle/marker"
import { BotStore } from "../bots/store"
import { clearBotWorkInputHistory } from "../bots/history-input-projection"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { scanStorageTree } from "./filesystem"
import * as storage from "./managed-paths"
import { validateDataFiles } from "./validate"

it("replays BotStore skill messages, work commands and schedules after consecutive volume changes", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-bot-skill-")))
  const roots = ["C-data", "D-data", "E-data"].map((name) => join(temp, name))
  const [source, middle, final] = roots
  let db: NativeSqliteAdapter | undefined
  const moves: ManagedStorageMove[] = []
  const location = vi
    .spyOn(storage, "activeManagedStorageMoves")
    .mockImplementation(() => moves)
  const skill = (root: string) => ({
    name: "Check",
    path: join(root, "skills", "check", "SKILL.md")
  })
  const open = (root: string) => {
    db = new NativeSqliteAdapter(new DatabaseSync(join(root, "bots", "control.sqlite")))
    return new BotStore(db)
  }
  try {
    await mkdir(join(source, "bots"), { recursive: true })
    await mkdir(join(source, "skills", "check"), { recursive: true })
    await writeFile(skill(source).path, "# Check")
    const oldWorkspace = join(source, "project-workspaces", "req-1")
    await mkdir(oldWorkspace, { recursive: true })
    const main = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
    main.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
    main.close()
    let store = open(source)
    const bot = store.create({ name: "Bot", instructions: "", color: "#123456", modelRef: null })
    const message = {
      botId: bot.id,
      requestId: "desktop",
      message: "review",
      explicitSkill: skill(source)
    }
    const block = formatSkillUseBlock(skill(source))
    const legacy = store.enqueue({
      botId: bot.id,
      requestId: "legacy-marker",
      message: "Run this\n" + block
    })
    // A renderer only submits the public message envelope. The original digest spelling
    // cannot be supplied alongside a fresh request by the caller.
    const completed = store.enqueue(
      parseSendBotMessage({
        ...message,
        requestSkillPath: "forged",
        origin: { kind: "user", requestSkillPath: "forged" }
      })
    )
    expect(completed.origin).not.toHaveProperty("requestSkillPath")
    store.transition(completed.id, "running")
    store.transition(completed.id, "completed")
    const hash = createHash("sha256")
      .update(
        canonicalBotMessageInput(message.message, undefined, undefined, message.explicitSkill)
      )
      .digest("hex")
    const check = [{ requestId: message.requestId, messageHash: hash }]
    expect(store.requestReceipts(bot.id, check)[0].state).toBe("accepted")
    const input = {
      botId: bot.id,
      operationId: "create",
      workspace: { kind: "directory" as const, path: oldWorkspace },
      title: "Review",
      goal: "Check it",
      explicitSkill: skill(source)
    }
    const created = store.createWork(input, undefined, input.workspace)
    const origin = store.enqueue({ botId: bot.id, requestId: "named", message: "Run Check" })
    store.transition(origin.id, "running")
    store.recordPreparedInput(origin.id, origin.message)
    const named = {
      taskId: origin.id,
      callId: "tool",
      key: "tool-key",
      namedSkill: { ...skill(source), requestId: origin.requestId }
    }
    const dispatch = store.continueSkillWork(named, created.work.id, "Check again")
    const scheduleInput = {
      name: "Routine " + oldWorkspace,
      message: "Check the historical location " + oldWorkspace,
      frequency: "interval" as const,
      intervalMinutes: 60,
      enabled: true
    }
    const routine = { taskId: origin.id, callId: "routine", key: "routine-key" }
    const execution = { source: routine, explicitSkill: skill(source), workId: created.work.id }
    const saved = store.saveSchedule(
      bot.id,
      scheduleInput,
      new Date(Date.now() + 3600000).toISOString(),
      undefined,
      undefined,
      execution
    )
    const reminder = store.saveSchedule(bot.id, { ...scheduleInput, enabled: false }, null)
    const fingerprints = () =>
      db!.exec("SELECT command_id,fingerprint FROM bot_work_commands ORDER BY command_id")[0].values
    const original = fingerprints()
    db!.close()
    db = undefined
    const botDatabase = join("bots", "control.sqlite")
    await cp(join(source, botDatabase), join(source, botDatabase + ".bak"))
    for (const [from, to] of [
      [source, middle],
      [middle, final]
    ]) {
      await cp(from, to, { recursive: true })
      await validateDataFiles(from, to, to, await scanStorageTree(from))
      await rename(from, from + "-offline")
    }
    for (const from of [source, middle])
      moves.push({ source: from, target: final })
    store = open(final)
    expect(fingerprints()).toEqual(original)
    expect(store.requestReceipts(bot.id, check)[0].state).toBe("accepted")
    expect(store.enqueue(message)).toMatchObject({
      id: completed.id,
      origin: { explicitSkill: skill(final) }
    })
    expect(store.enqueue({ ...message, explicitSkill: skill(final) }).id).toBe(completed.id)
    expect(() => store.enqueue({ ...message, message: "different" })).toThrow("另一条消息")
    expect(store.createWork(input)).toMatchObject({
      work: { id: created.work.id },
      task: { origin: { explicitSkill: skill(final) } }
    })
    expect(store.workInputContext(dispatch.task.id)?.explicitSkill).toEqual(skill(final))
    expect(store.schedules().find((row) => row.id === saved.id)).toMatchObject({
      ...scheduleInput, explicitSkill: skill(final)
    })
    expect(store.schedules().find((row) => row.id === reminder.id)).toEqual(reminder)
    const backup = new DatabaseSync(join(final, botDatabase + ".bak"), { readOnly: true })
    try {
      const select = backup.prepare("SELECT payload FROM bot_schedules WHERE id=?")
      expect(JSON.parse(String(select.get(saved.id)?.payload))).toMatchObject({
        ...scheduleInput, explicitSkill: skill(final)
      })
      expect(JSON.parse(String(select.get(reminder.id)?.payload))).toEqual(reminder)
    } finally {
      backup.close()
    }
    if (process.platform === "win32") {
      expect(store.getTask(legacy.id).message).toBe(legacy.message)
      expect(selectedMainBotSkill(store.getTask(legacy.id))).toMatchObject(skill(final))
      expect(
        store.createWork({
          ...input,
          workspace: { kind: "directory", path: join(final, "project-workspaces", "req-1") },
          explicitSkill: skill(final)
        }).task.id
      ).toBe(created.task.id)
      const live = { ...named, namedSkill: { ...skill(final), requestId: origin.requestId } }
      expect(store.continueSkillWork(live, created.work.id, "Check again").task.id).toBe(
        dispatch.task.id
      )
      expect(() => store.continueSkillWork(live, created.work.id, "Another message")).toThrow(
        "不同内容"
      )
      expect(
        store.saveSchedule(bot.id, scheduleInput, saved.nextRunAt, undefined, undefined, {
          ...execution,
          explicitSkill: skill(final)
        }).id
      ).toBe(saved.id)
    }
    expect(fingerprints()).toEqual(original)
    store.transition(created.task.id, "running")
    store.transition(created.task.id, "completed")
    clearBotWorkInputHistory(db!, {
      botId: bot.id,
      workId: created.work.id,
      threadId: created.work.threadId
    })
    const originalHash = createHash("sha256")
      .update(canonicalBotMessageInput(input.goal, undefined, undefined, skill(source)))
      .digest("hex")
    expect(
      store.requestReceipts(
        bot.id,
        [{ requestId: created.task.requestId, messageHash: originalHash }],
        created.work.id
      )[0].state
    ).toBe("accepted")
    expect(
      db!.exec("SELECT message_hash FROM bot_task_receipts WHERE request_id=?", [
        created.task.requestId
      ])[0].values[0][0]
    ).toBe(originalHash)
  } finally {
    db?.close()
    location.mockRestore()
    await rm(temp, { recursive: true, force: true })
  }
})
