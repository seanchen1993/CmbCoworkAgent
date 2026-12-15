import { expect, it } from "vitest"
import type { BotBrowserState } from "../../../shared/bots/contracts"
import { BotPreviewSchedule } from "./bot-preview-schedule"

const still: BotBrowserState = {
  pages: [{ id: "a", title: "A", url: "https://example.test/a" }],
  pageId: "a", image: "frame", generation: 3, control: "bot", frameRevision: 7
}

it("backs off for matching images and returns to the working cadence on activity", () => {
  const schedule = new BotPreviewSchedule()
  for (const delay of [2500, 2500, 5000, 5000, 10000]) {
    schedule.next(still, false)
    expect(schedule.delay).toBe(delay)
    expect(schedule.passive).toBe(false)
  }
  schedule.next({ ...still, frameRevision: 8 }, false)
  expect(schedule.delay).toBe(2500)
})

it("retains the final frame after release but never shows it for a different page or lease", () => {
  const schedule = new BotPreviewSchedule()
  const done = { ...still, delivered: true }
  const status = { ...done, image: null }
  for (const change of [
    { pageId: "b" }, { generation: 4 }, { pages: [] }, { frameRevision: 8 },
    { pages: [{ ...still.pages[0], url: "https://example.test/b" }] },
    { dialogPending: true }, { control: "human" as const }, { delivered: false }
  ]) {
    schedule.next(done, false)
    expect(schedule.passive).toBe(false)
    schedule.next(done, false)
    expect(schedule.passive).toBe(true)
    expect(schedule.next(status, true).image).toBe(still.image)
    expect(schedule.next({ ...status, pageId: null }, true)).toMatchObject({ image: still.image, pageId: "a" })
    expect(schedule.next({ ...status, ...change }, true).image).toBeNull()
    expect(schedule.passive).toBe(false)
  }
})
