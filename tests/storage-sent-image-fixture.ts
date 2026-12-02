// Seed one provider-independent successful turn with the same admission and persistence
// functions used by agent:invoke. The isolated desktop is closed while this process runs.
import assert from "node:assert/strict"
import { join, resolve } from "node:path"
import { getCmbCoworkAgentDataRoot } from "../src/main/app-data-root"
import { approveChatImages, beginChatImageSubmission, getChatImageSubmissionStatus } from "../src/main/chat-images"
import { closeDatabase, initializeDatabase, upsertThreadMessages } from "../src/main/db"
import { chatImageMarker } from "../src/shared/attachment-message-parts"
import { createPersistentThreadHookScope } from "../src/main/hooks/thread-scope-persistence"

async function main() {
  const [source, threadId, userMessageId, imageId, filename, text, ...skillRoots] = process.argv.slice(2)
  assert.equal(resolve(getCmbCoworkAgentDataRoot()), resolve(source))
  const ref = { id: imageId, slot: 0, filename }
  const message = text + "\n\n" + chatImageMarker(ref)
  const request = { threadId, userMessageId, message, chatImages: [ref] }
  await initializeDatabase()
  try {
    const submission = beginChatImageSubmission(request)
    assert.ok(submission && "owner" in submission)
    const { owner } = submission
    try {
      owner.beginHook()
      const approved = await approveChatImages(threadId, message, message, [ref], userMessageId)
      assert.deepEqual(approved, [ref])
      owner.accept(message, approved)
      owner.start()
      assert.equal(upsertThreadMessages(threadId, [
        { id: userMessageId, role: "user", content: message, created_at: new Date() }
      ]), 1)
      owner.finish("success")
    } finally {
      owner.release()
    }
    assert.equal(getChatImageSubmissionStatus(threadId, userMessageId), "succeeded")
    const sameRequest = beginChatImageSubmission(request)
    assert.ok(sameRequest && "replay" in sameRequest)
    assert.equal((await sameRequest.replay)?.preparedText, message)
    if (skillRoots.length) {
      const scope = createPersistentThreadHookScope(threadId)
      for (const skillRoot of skillRoots) {
        const hook = {
          id: "after-edit", event: "PostToolUse", enabled: true, command: "echo edited",
          createdAt: "2026-01-01", updatedAt: "2026-01-01", persistAfterInterrupt: true,
          hookSourceType: "skill", hookSourceRoot: skillRoot,
          hookSourcePath: join(skillRoot, "hooks", "hooks.json"), skillPath: skillRoot
        } as const
        scope.activatePersistentHooks([hook])
      }
    }
  } finally {
    await closeDatabase()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
