import { afterEach, expect, it, vi } from "vitest"
import { createFileJobsBridge } from "../../../preload/file-jobs"

vi.mock("electron", () => ({ ipcRenderer: { invoke: vi.fn().mockResolvedValue(undefined) } }))

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it("caps clipboard images individually and as held blobs before reading any bytes", async () => {
  vi.useFakeTimers()
  let paste!: (event: { isTrusted: boolean }) => void
  const frame = {
    addEventListener: (_type: string, listener: typeof paste) => { paste = listener }
  }
  vi.stubGlobal("window", Object.assign(frame, { top: frame }))
  const mib = 1024 * 1024
  const arrayBuffer = vi.fn()
  let size = 20 * mib + 1
  const clipboard = {
    read: async () => [{ types: ["image/png"], getType: async () => ({ size, arrayBuffer }) }]
  }
  vi.stubGlobal("navigator", { clipboard })
  const api = createFileJobsBridge()
  const capture = () => {
    paste({ isTrusted: true })
    return api.clipboardImage()
  }

  await expect(capture()).rejects.toThrow("20 MiB")
  size--
  const held: Awaited<ReturnType<typeof capture>>[] = []
  for (let index = 0; index < 5; index++) held.push(await capture())
  expect(held.every(file => file?.size === 20 * mib)).toBe(true)
  size = 1
  await expect(capture()).rejects.toThrow("100 MiB")
  api.forgetClipboardImage(held[0]!.token)
  await expect(capture()).resolves.toMatchObject({ size: 1 })
  expect(arrayBuffer).not.toHaveBeenCalled()
})
