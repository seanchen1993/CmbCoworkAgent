import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import initSqlJs from "sql.js"
import { expect, it } from "vitest"
import type { RemoteImEventV1 } from "../../shared/im-gateway-contract"
import { ImConversationStateStore, type ImTargetSnapshot } from "../services/im/conversation-state"
import { ImEventStore } from "../services/im/event-store"
import { ensureManagedImInboxDirectory } from "../services/im/inbox-service"
import { ensureImServiceSchema } from "../services/im/schema"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

it("reopens IM events with their original grants and migrated target workspaces on redelivery", async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "cmb-im-target-")))
  const source = join(fixture, "old")
  const target = join(fixture, "new")
  const payload = join(fixture, "payload")
  const dbName = "cmbcoworkagent.sqlite"
  const owner = { principalId: "owner", conversationKey: "conversation" }
  const SQL = await initSqlJs()
  let db = new SQL.Database()
  const persistence = {
    getDatabase: () => db,
    markDirty: () => {},
    flushStrict: async () => {},
    now: () => 1
  }
  try {
    const inbox = await ensureManagedImInboxDirectory(source, owner.conversationKey)
    const project = join(source, "project-workspaces", "feature")
    await mkdir(project, { recursive: true })
    const external = join(fixture, "external")
    const targets: ImTargetSnapshot[] = [
      { kind: "inbox", targetId: "inbox", threadId: "t1", workspacePath: inbox },
      {
        kind: "feature",
        targetId: "feature",
        threadId: "t2",
        workspacePath: project,
        bindingId: "binding",
        grantId: "feature-grant",
        grantVersion: 3,
        projectId: "project",
        featureSlug: "feature",
        featureTitle: inbox
      },
      {
        kind: "thread",
        targetId: "external",
        threadId: "t3",
        workspacePath: external,
        title: inbox,
        grantId: "thread-grant",
        grantVersion: 4
      }
    ]
    ensureImServiceSchema(db)
    db.run("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
    const conversations = new ImConversationStateStore(persistence)
    const events = new ImEventStore(persistence)
    const envelopes: RemoteImEventV1[] = []
    await conversations.ensureConversation(owner)
    for (const [index, snapshot] of targets.entries()) {
      await conversations.registerTarget(owner.conversationKey, snapshot, { activate: true })
      const event: RemoteImEventV1 = {
        ...owner,
        schemaVersion: 1,
        eventId: "event-" + index,
        platformMessageId: "msg-" + index,
        conversationSeq: index + 1,
        message: { type: "text", text: inbox },
        occurredAt: "2026-07-23T08:00:00.000Z",
        lease: { id: "lease-" + index, expiresAt: "2026-07-23T09:00:00.000Z" }
      }
      envelopes.push(event)
      await events.receiveEvent(event, snapshot)
    }
    const before = db.export()
    await writeFile(join(source, dbName), before)
    await writeFile(join(source, dbName + ".bak"), before)
    await cp(source, payload, { recursive: true })
    await validateDataFiles(source, payload, target, await scanStorageTree(source))
    for (const name of [dbName, dbName + ".bak"]) {
      db.close()
      db = new SQL.Database(await readFile(join(payload, name)))
      const recovered = new ImEventStore(persistence)
      for (const [i, snapshot] of targets.entries()) {
        const workspacePath =
          i === 2 ? external : join(target, relative(source, snapshot.workspacePath))
        const expected = { ...snapshot, workspacePath }
        const event = envelopes[i]
        expect(
          conversations
            .listTargets(owner.conversationKey)
            .find((entry) => entry.snapshot.targetId === snapshot.targetId)?.snapshot
        ).toMatchObject(expected)
        expect(recovered.getEvent(event.eventId)?.targetSnapshot).toEqual(expected)
        const duplicate = await recovered.receiveEvent(event, targets[2])
        expect(duplicate.duplicate).toBe(true)
        expect(duplicate.event.targetSnapshot).toEqual(expected)
        expect(duplicate.event.messageText).toBe(inbox)
      }
      expect(db.exec("SELECT workspace_path FROM im_feature_bindings")[0].values[0][0]).toBe(
        join(target, relative(source, project))
      )
    }
    expect(await readFile(join(source, dbName))).toEqual(Buffer.from(before))
  } finally {
    db.close()
    await rm(fixture, { recursive: true, force: true })
  }
})
