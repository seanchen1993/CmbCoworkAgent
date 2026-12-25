import { expect, it, vi } from "vitest"
import { imSpeakerDirectory, notifyImMemberRoles, onImMemberRoles } from "./bot-im-speakers"
import type { BotImSpeaker } from "../../../shared/bots/im-mentions"

const member: BotImSpeaker = { kind: "member", name: "陈安", memberRef: "a".repeat(64) }
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

it("coalesces overlapping mounted speakers in batches of 100 and releases inactive entries", async () => {
  const lookup = vi.fn(async (ids: string[]) => Object.fromEntries(ids.map(id => [id, member])))
  const directory = imSpeakerDirectory(lookup)
  const release = Array.from({ length: 205 }, (_, i) => directory.subscribe(String(i), () => {}))
  const last = directory.subscribe("0", vi.fn())
  release[50]()
  await tick()
  expect(lookup.mock.calls.map(([ids]) => ids.length)).toEqual([100, 100, 4])
  expect(directory.read("50")).toBeUndefined()
  expect(directory.read("204")).toEqual(member)
  release.forEach(off => off())
  expect(directory.read("0")).toEqual(member)
  last()
  expect(directory.read("0")).toBeUndefined()
  directory.refresh()
  await tick()
  expect(lookup).toHaveBeenCalledTimes(3)
})

it("does not publish stale results after a new revision, a page change or a revoked grant", async () => {
  const old = Promise.withResolvers<Record<string, BotImSpeaker>>()
  const lookup = vi.fn(async (): Promise<Record<string, BotImSpeaker>> => ({ kept: member }))
    .mockImplementationOnce(() => old.promise)
  const directory = imSpeakerDirectory(lookup)
  const change = vi.fn()
  directory.subscribe("kept", change)
  const release = directory.subscribe("gone", change)
  await tick()
  release()
  directory.refresh()
  old.resolve({ kept: { ...member, name: "旧账号" }, gone: member })
  await tick()
  expect(change).toHaveBeenCalledTimes(1)
  expect(directory.read("kept")).toEqual(member)
  expect(directory.read("gone")).toBeUndefined()
  lookup.mockRejectedValueOnce(new Error("grant revoked"))
  directory.refresh()
  await tick()
  expect(directory.read("kept")).toBeUndefined()
})

it("matches speaker updates by stable reference, never by name, and leaves historic inputs untouched", async () => {
  const input = { first: member, next: member, other: { ...member, memberRef: "b".repeat(64) } }
  const directory = imSpeakerDirectory(async () => input)
  for (const id of Object.keys(input)) directory.subscribe(id, vi.fn())
  await tick()
  const off = onImMemberRoles(({ memberRef, roles }) => directory.setRoles(memberRef, roles))
  try { notifyImMemberRoles("group", 1, member.memberRef!, ["测试"]) } finally { off() }
  expect(directory.read("first")?.businessRoles).toEqual(["测试"])
  expect(directory.read("next")?.businessRoles).toEqual(["测试"])
  expect(directory.read("other")?.businessRoles).toBeUndefined()
  expect(member.businessRoles).toBeUndefined()
})
