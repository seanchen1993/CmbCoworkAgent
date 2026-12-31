import { afterEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { NativeSqliteAdapter } from "../../db/native-sqlite-adapter"
import { createDesignState } from "../../../shared/managed-design-session"
import { DesignRunManager } from "./run-manager"
import { DesignSessionStore } from "./session-store"
import { readCapturePreviewFile } from "./capture-preview"
import { DesignUrlImportService } from "./url-import-service"
import type { CaptureAssetOptions } from "./capture-assets"
import type { DesignImportProgress, DesignImportRequest } from "../../../shared/design-url-import"

const directories: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true })
})
async function fixture(restrictedReason?: string) {
  const workspacePath = await fs.mkdtemp(path.join(os.tmpdir(), "capture-service-"))
  directories.push(workspacePath)
  const dispose = vi.fn(),
    assertCurrent = vi.fn()
  const dependencies = {
    capture: vi.fn(async () => ({
      snapshot: {
        html: "<html><body><p>captured</p></body></html>",
        title: "Target",
        url: "https://site.test/private?token=secret",
        textLength: 8,
        warnings: [],
        restrictedReason
      },
      screenshot: Buffer.from("png"),
      warnings: [],
      readBlob: async () => null,
      assertCurrent,
      dispose
    })),
    localize: vi.fn(async (input: CaptureAssetOptions) => ({
      html: input.html,
      warnings: [],
      resources: []
    })),
    validate: vi.fn<(filePath: string, signal: AbortSignal) => Promise<void>>().mockResolvedValue(),
    fetch: vi.fn()
  }
  const request: DesignImportRequest = {
    requestId: "capture-test",
    source: "url",
    url: "https://site.test/private",
    workspacePath
  }
  return { service: new DesignUrlImportService(dependencies), dependencies, request, dispose }
}

describe("design URL import lifecycle", () => {
  it("keeps an unsuccessful adoption cancellable and a successful adoption durable", async () => {
    const { service, request } = await fixture()
    const captured = await service.run(1, request, () => undefined)
    expect(captured.success).toBe(true)
    expect(() => service.adopt(2, request.requestId, () => undefined)).toThrow("已过期")
    expect(() => service.adopt(1, request.requestId, () => { throw new Error("write failed") }))
      .toThrow("write failed")
    expect(await service.finish(1, request.requestId, false)).toBe(true)
    await expect(fs.stat(captured.artifactPath!)).rejects.toMatchObject({ code: "ENOENT" })
    const retry = { ...request, requestId: "retry" }
    const result = await service.run(1, retry, () => undefined)
    expect(service.adopt(1, retry.requestId, paths => paths.artifactPath)).toBe(result.artifactPath)
    expect(await service.finish(1, retry.requestId, false)).toBe(false)
    await expect(fs.readFile(result.artifactPath!, "utf8")).resolves.toContain("captured")
  })

  it("forwards the remaining optional budget and coalesces live counts before validation", async () => {
    const { service, request, dependencies } = await fixture()
    vi.useFakeTimers()
    const page = await dependencies.capture()
    const start = Date.now()
    dependencies.capture.mockImplementationOnce(async () => {
      vi.setSystemTime(start + 12_000)
      return page
    })
    let started!: (input: CaptureAssetOptions) => void
    const localizing = new Promise<CaptureAssetOptions>((resolve) => {
      started = resolve
    })
    let finish!: () => void
    dependencies.localize.mockImplementation(async (input) => {
      await new Promise<void>((resolve) => {
        finish = resolve
        started(input)
      })
      return { html: input.html, warnings: [], resources: [] }
    })
    const events: DesignImportProgress[] = []
    const running = service.run(1, request, (event) => events.push(event))
    const input = await localizing
    const messages = () =>
      events.filter(({ stage }) => stage === "saving_assets").map(({ message }) => message)
    expect(input.optionalBudgetMs).toBe(28_000)
    expect(input.preferSessionCache).toBe(false)
    input.onProgress!({ completed: 0, total: 2 })
    input.onProgress!({ completed: 1, total: 3 })
    input.onProgress!({ completed: 2, total: 3 })
    await vi.advanceTimersByTimeAsync(249)
    expect(messages()).toEqual(["保存样式、图片和字体资源", "正在保存页面资源（0/2）"])
    await vi.advanceTimersByTimeAsync(1)
    expect(messages().at(-1)).toBe("正在保存页面资源（2/3）")
    input.onProgress!({ completed: 3, total: 3 })
    finish()
    expect((await running).status).toBe("completed")
    expect(events.slice(-3).map(({ stage, message }) => [stage, message])).toEqual([
      ["saving_assets", "正在保存页面资源（3/3）"],
      ["validating", "验证页面快照和本地资源"],
      ["completed", "页面和资源已还原"]
    ])
    await service.finish(1, request.requestId, false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(["failed", "cancelled"])(
    "clears pending asset counts when the job is %s",
    async (status) => {
      const { service, request, dependencies } = await fixture()
      vi.useFakeTimers()
      const page = await dependencies.capture()
      const start = Date.now()
      dependencies.capture.mockImplementationOnce(async () => {
        vi.setSystemTime(start + 45_000)
        return page
      })
      let started!: (input: CaptureAssetOptions) => void
      const localizing = new Promise<CaptureAssetOptions>((resolve) => {
        started = resolve
      })
      let fail!: (reason: Error) => void
      dependencies.localize.mockImplementation(
        (input) =>
          new Promise((_, reject) => {
            fail = reject
            input.signal.addEventListener("abort", () => reject(input.signal.reason), {
              once: true
            })
            started(input)
          })
      )
      const events: DesignImportProgress[] = []
      const running = service.run(1, request, (event) => events.push(event))
      const input = await localizing
      expect(input.optionalBudgetMs).toBe(0)
      input.onProgress!({ completed: 0, total: 2 })
      input.onProgress!({ completed: 1, total: 2 })
      if (status === "cancelled") expect(service.cancel(1, request.requestId)).toBe(true)
      else fail(new Error("localization failed"))
      expect((await running).status).toBe(status)
      expect(vi.getTimerCount()).toBe(0)
      input.onProgress!({ completed: 2, total: 2 })
      await vi.advanceTimersByTimeAsync(250)
      expect(events.at(-1)?.stage).toBe(status)
      expect(events.map(({ message }) => message)).not.toContain("正在保存页面资源（1/2）")
      expect(dependencies.validate).not.toHaveBeenCalled()
    }
  )

  it.skipIf(process.platform === "win32")(
    "preserves a selected workspace alias while rejecting an escaped artifact directory",
    async () => {
      const { service, request } = await fixture()
      const aliases = await fs.mkdtemp(path.join(os.tmpdir(), "capture-alias-"))
      directories.push(aliases)
      const alias = path.join(aliases, "workspace")
      await fs.symlink(request.workspacePath, alias)
      const result = await service.run(1, { ...request, workspacePath: alias }, vi.fn())
      expect(result.success).toBe(true)
      expect(result.artifactPath).toMatch(new RegExp(`^${alias}`))
      await service.finish(1, request.requestId, true)
      const escape = await fixture()
      await fs.symlink(
        request.workspacePath,
        path.join(escape.request.workspacePath, ".cmb-design")
      )
      expect((await escape.service.run(2, escape.request, vi.fn())).error).toContain("符号链接")
    }
  )
  it("commits a complete package and transfers ownership only after the renderer accepts it", async () => {
    const { service, request, dispose } = await fixture()
    const progress: DesignImportProgress[] = []
    const result = await service.run(1, request, (event) => progress.push(event))
    expect(result.success).toBe(true)
    expect(result.finalUrl).toBe("https://site.test/private")
    expect(await fs.readFile(result.artifactPath!, "utf8")).toContain("data-design-capture-runtime")
    expect(
      await fs.readFile(
        path.join(path.dirname(result.artifactPath!), "capture-manifest.json"),
        "utf8"
      )
    ).not.toContain("secret")
    expect(await service.finish(2, request.requestId, false)).toBe(false)
    expect(await service.finish(1, request.requestId, true)).toBe(true)
    expect(service.cancel(1, request.requestId)).toBe(false)
    expect(progress.at(-1)?.stage).toBe("completed")
    expect(dispose).toHaveBeenCalledOnce()
  })

  it("validates the final path without renaming files already opened by the validation browser", async () => {
    const { service, request, dependencies } = await fixture()
    let validatedPath: string | undefined
    dependencies.validate.mockImplementation(async (filePath) => {
      validatedPath = filePath
      expect(path.basename(path.dirname(filePath))).toMatch(/^capture-/)
      expect(await fs.readFile(filePath, "utf8")).toContain("data-design-capture-runtime")
      expect((await fs.readdir(path.dirname(filePath))).sort()).toEqual([
        "capture-manifest.json",
        "index.html",
        "source-preview.png"
      ])
    })
    const result = await service.run(1, request, vi.fn())
    expect(result.success, result.error).toBe(true)
    expect(result.artifactPath).toBe(validatedPath)
    await service.finish(1, request.requestId, false)
  })

  it.each(["EPERM", "EACCES", "EBUSY"])(
    "recovers from transient %s directory locks before validating the capture",
    async (code) => {
      const { service, request, dependencies } = await fixture()
      const rename = fs.rename.bind(fs)
      const locked = Object.assign(new Error("directory temporarily locked"), { code })
      const spy = vi
        .spyOn(fs, "rename")
        .mockRejectedValueOnce(locked)
        .mockRejectedValueOnce(locked)
        .mockImplementation(async (source, target) => {
          expect(dependencies.validate).not.toHaveBeenCalled()
          return rename(source, target)
        })
      const result = await service.run(1, request, vi.fn())
      expect(result.success, result.error).toBe(true)
      expect(spy).toHaveBeenCalledTimes(3)
      expect(dependencies.capture).toHaveBeenCalledOnce()
      expect(dependencies.localize).toHaveBeenCalledOnce()
      expect(dependencies.validate).toHaveBeenCalledOnce()
      expect(await fs.readdir(path.join(request.workspacePath, ".cmb-design"))).toEqual([
        path.basename(path.dirname(result.artifactPath!))
      ])
      await service.finish(1, request.requestId, false)
    }
  )

  it("stops retrying a persistent directory lock and cleans the uncommitted package", async () => {
    const { service, request, dependencies, dispose } = await fixture()
    const spy = vi
      .spyOn(fs, "rename")
      .mockRejectedValue(Object.assign(new Error("directory remains locked"), { code: "EPERM" }))
    const progress: DesignImportProgress[] = []
    const result = await service.run(1, request, (event) => progress.push(event))
    expect(result.status).toBe("failed")
    expect(result.error).toBe("directory remains locked")
    expect(spy.mock.calls.length).toBeGreaterThan(1)
    expect(spy.mock.calls.length).toBeLessThanOrEqual(7)
    expect(dependencies.validate).not.toHaveBeenCalled()
    expect(progress.at(-1)?.stage).toBe("failed")
    expect(await fs.readdir(path.join(request.workspacePath, ".cmb-design"))).toEqual([])
    expect(dispose).toHaveBeenCalledOnce()
    expect(service.cancel(1, request.requestId)).toBe(false)
  })

  it("does not retry unrelated rename failures", async () => {
    const { service, request, dependencies } = await fixture()
    const spy = vi
      .spyOn(fs, "rename")
      .mockRejectedValue(Object.assign(new Error("storage unavailable"), { code: "EIO" }))
    const result = await service.run(1, request, vi.fn())
    expect(result.status).toBe("failed")
    expect(result.error).toBe("storage unavailable")
    expect(spy).toHaveBeenCalledOnce()
    expect(dependencies.validate).not.toHaveBeenCalled()
    expect(await fs.readdir(path.join(request.workspacePath, ".cmb-design"))).toEqual([])
  })

  it("cancels during a directory-lock retry without validating or publishing the capture", async () => {
    const { service, request, dependencies } = await fixture()
    let cancellation: ReturnType<typeof setTimeout> | undefined
    const spy = vi.spyOn(fs, "rename").mockImplementation(async () => {
      cancellation = setTimeout(() => service.cancel(1, request.requestId), 10)
      throw Object.assign(new Error("directory temporarily locked"), { code: "EPERM" })
    })
    try {
      const progress: DesignImportProgress[] = []
      const result = await service.run(1, request, (event) => progress.push(event))
      expect(result.status).toBe("cancelled")
      expect(spy).toHaveBeenCalledOnce()
      expect(dependencies.validate).not.toHaveBeenCalled()
      expect(progress.at(-1)?.stage).toBe("cancelled")
      expect(progress.some((event) => event.stage === "completed")).toBe(false)
      expect(await fs.readdir(path.join(request.workspacePath, ".cmb-design"))).toEqual([])
    } finally {
      clearTimeout(cancellation)
    }
  })

  it("cleans an installed capture cancelled before validation", async () => {
    const { service, request, dependencies } = await fixture()
    const rename = fs.rename.bind(fs)
    vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      await rename(source, target)
      service.cancel(1, request.requestId)
    })
    const result = await service.run(1, request, vi.fn())
    expect(result.status).toBe("cancelled")
    expect(dependencies.validate).not.toHaveBeenCalled()
    expect(await fs.readdir(path.join(request.workspacePath, ".cmb-design"))).toEqual([])
  })

  it("removes the installed package when validation fails and never publishes it", async () => {
    const { service, request, dependencies } = await fixture()
    dependencies.validate.mockRejectedValue(
      new Error(
        "快照预览验证失败，正文、图片或资源不完整（远程资源 image https://user:pass@site.test/image?token=secret#key）"
      )
    )
    const progress: DesignImportProgress[] = []
    const result = await service.run(1, request, (event) => progress.push(event))
    expect(result.status).toBe("failed")
    expect(result.error).toBe(
      "快照预览验证失败，正文、图片或资源不完整（远程资源 image https://site.test/image）"
    )
    expect(progress.at(-1)?.message).toBe(result.error)
    expect(progress.some((event) => event.stage === "completed")).toBe(false)
    expect(await service.finish(1, request.requestId, true)).toBe(false)
    expect(await fs.readdir(path.join(request.workspacePath, ".cmb-design"))).toEqual([])
  })

  it("reports the active stage when the overall deadline expires and removes the capture", async () => {
    const { service, request, dependencies, dispose } = await fixture()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    let validating!: () => void
    const started = new Promise<void>((resolve) => {
      validating = resolve
    })
    dependencies.validate.mockImplementation(
      (_file, signal) =>
        new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          validating()
        })
    )
    const progress = vi.fn()
    const running = service.run(1, request, progress)
    await started
    await vi.advanceTimersByTimeAsync(60_000)
    const result = await running
    expect(result.status).toBe("failed")
    expect(result.error).toContain("页面还原超过 60 秒（验证快照）")
    expect(progress).toHaveBeenLastCalledWith({
      requestId: request.requestId,
      stage: "failed",
      message: result.error
    })
    expect(await fs.readdir(path.join(request.workspacePath, ".cmb-design"))).toEqual([])
    expect(dispose).toHaveBeenCalledOnce()
  })

  it("preserves the validation failure and releases the job if cleanup is also blocked", async () => {
    const { service, request, dependencies, dispose } = await fixture()
    dependencies.validate.mockRejectedValue(new Error("snapshot validation failed"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(fs, "rm").mockRejectedValueOnce(
      Object.assign(new Error("capture is still locked"), { code: "EPERM" })
    )
    const result = await service.run(1, request, vi.fn())
    expect(result.status).toBe("failed")
    expect(result.error).toBe("snapshot validation failed")
    expect(warn).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
    expect(service.cancel(1, request.requestId)).toBe(false)
    expect(await service.finish(1, request.requestId, true)).toBe(false)
  })

  it("requests user action and releases the capture browser without saving a login page", async () => {
    const { service, request, dispose, dependencies } = await fixture("需要登录")
    const result = await service.run(1, request, vi.fn())
    expect(result.status).toBe("needs_user_action")
    expect(result.screenshotDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(dependencies.localize).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledOnce()
    expect(await fs.readdir(request.workspacePath)).toEqual([])
  })

  it("keeps frame reads scoped to the owner through preparation, adoption and reopening", async () => {
    const { service, request, dependencies } = await fixture()
    request.workspacePath = await fs.realpath(request.workspacePath)
    const id = "ds_1234abcd"
    const html = '<iframe data-design-capture-frame="f_1" src="frames/f_1.html"></iframe>'
    dependencies.localize.mockImplementationOnce(async () => ({
      html, resources: [], warnings: [], frames: [{ id: "f_1", html: "<p>embedded content</p>" }]
    }))
    const captured = await service.run(1, request, vi.fn())
    expect(captured.success, captured.error).toBe(true)
    expect(service.preparedPreviewPath(1, id)).toBeUndefined()
    const prepared = await service.prepareForEditing(1, request.requestId, id)
    expect(prepared.success, prepared.error).toBe(true)
    const frame = path.join(path.dirname(prepared.artifactPath!), "frames", "f_1.html")
    const pending = service.preparedPreviewPath.bind(service)
    await expect(readCapturePreviewFile(2, frame, "text", pending))
      .rejects.toMatchObject({ name: "RendererFileAccessDeniedError", reason: "access-denied" })
    expect((await readCapturePreviewFile(1, frame, "text", pending))?.buffer.toString()).toContain("embedded content")
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const open = () => new DesignRunManager(store, {
        execute: vi.fn(), abort: vi.fn(), finalize: event => event, publish: vi.fn()
      })
      const manager = open()
      service.adopt(1, request.requestId, ({ editingPath, baseline }) => {
        if (!editingPath) throw new Error("Missing editable copy")
        expect(pending(1, id)).toBe(editingPath)
        manager.create({
          id, workspacePath: request.workspacePath,
          meta: { id, title: "Test", createdAt: 1, updatedAt: 1, kind: "import_url" },
          state: { ...createDesignState(), html, artifactPath: editingPath }
        }, false, undefined, { kind: "webpage", generationScope: "delta", baseline })
        expect(manager.capturePreviewPath(id)).toBe(editingPath)
      })
      expect(pending(1, id)).toBeUndefined()
      const reopened = open()
      const result = await readCapturePreviewFile(1, frame, "text", (_, key) => reopened.capturePreviewPath(key))
      expect(result?.buffer.toString()).toContain("embedded content")
    } finally {
      db.close()
    }
  })

  it("prepares an editable copy with its resources and retains it after acceptance", async () => {
    const { service, request } = await fixture()
    const captured = await service.run(1, request, vi.fn())
    const source = path.dirname(captured.artifactPath!)
    await fs.mkdir(path.join(source, "assets"))
    await fs.writeFile(path.join(source, "assets", "page.css"), "h1 { color: red }")
    const prepared = await service.prepareForEditing(1, request.requestId, "ds_1234abcd1234abcd1234abcd1234abcd")
    expect(prepared.success, prepared.error).toBe(true)
    expect(prepared.artifactPath).toBe(
      path.join(request.workspacePath, ".cmb-design", "ds_1234abcd1234abcd1234abcd1234abcd_design-main", "index.html")
    )
    expect(await fs.readFile(prepared.artifactPath!, "utf8")).toBe(captured.html)
    expect(
      await fs.readFile(
        path.join(path.dirname(prepared.artifactPath!), "assets", "page.css"),
        "utf8"
      )
    ).toContain("color: red")
    expect(await service.finish(1, request.requestId, true)).toBe(true)
    await expect(fs.stat(source)).rejects.toThrow()
    expect((await fs.stat(prepared.artifactPath!)).isFile()).toBe(true)
  })

  it("rejects another window, invalid session IDs and replacing an existing design", async () => {
    const { service, request } = await fixture()
    await service.run(1, request, vi.fn())
    expect((await service.prepareForEditing(2, request.requestId, "ds_1234abcd")).success).toBe(
      false
    )
    expect((await service.prepareForEditing(1, request.requestId, "../escape")).success).toBe(false)
    const existing = path.join(request.workspacePath, ".cmb-design", "ds_1234abcd_design-main")
    await fs.mkdir(existing)
    await fs.writeFile(path.join(existing, "index.html"), "existing design")
    expect((await service.prepareForEditing(1, request.requestId, "ds_1234abcd")).success).toBe(
      false
    )
    await service.finish(1, request.requestId, false)
    expect(await fs.readFile(path.join(existing, "index.html"), "utf8")).toBe("existing design")
  })

  it("removes both the capture and editable copy when preparation is cancelled", async () => {
    const { service, request } = await fixture()
    const captured = await service.run(1, request, vi.fn())
    const prepared = await service.prepareForEditing(1, request.requestId, "ds_1234abcd")
    expect(prepared.success, prepared.error).toBe(true)
    expect(service.preparedPreviewPath(1, "ds_1234abcd")).toBe(prepared.artifactPath)
    expect((await service.prepareForEditing(1, request.requestId, "ds_5678abcd")).success).toBe(
      false
    )
    await service.finish(1, request.requestId, false)
    expect(service.preparedPreviewPath(1, "ds_1234abcd")).toBeUndefined()
    await expect(fs.stat(captured.artifactPath!)).rejects.toThrow()
    await expect(fs.stat(prepared.artifactPath!)).rejects.toThrow()
  })

  it("cannot accept or resurrect an editing copy cancelled during resource copying", async () => {
    const { service, request } = await fixture()
    await service.run(1, request, vi.fn())
    let release!: () => void
    let started!: () => void
    const copying = new Promise<void>((resolve) => {
      started = resolve
    })
    const paused = new Promise<void>((resolve) => {
      release = resolve
    })
    const copy = fs.cp.bind(fs)
    const spy = vi.spyOn(fs, "cp").mockImplementationOnce(async (source, target, options) => {
      started()
      await paused
      return copy(source, target, options)
    })
    try {
      const preparing = service.prepareForEditing(1, request.requestId, "ds_1234abcd")
      await copying
      expect(service.preparedPreviewPath(1, "ds_1234abcd")).toBeUndefined()
      expect(await service.finish(1, request.requestId, true)).toBe(false)
      await service.finish(1, request.requestId, false)
      release()
      expect((await preparing).success).toBe(false)
      expect(await fs.readdir(path.join(request.workspacePath, ".cmb-design"))).toEqual([])
    } finally {
      release()
      spy.mockRestore()
    }
  })

  it("cleans staged files after failure and ignores cancellation by another window", async () => {
    const { service, request, dispose, dependencies } = await fixture()
    dependencies.validate.mockImplementation(async () => {
      expect(service.cancel(2, request.requestId)).toBe(false)
      expect(service.cancel(1, request.requestId)).toBe(true)
    })
    const result = await service.run(1, request, vi.fn())
    expect(result.status).toBe("cancelled")
    expect(await fs.readdir(path.join(request.workspacePath, ".cmb-design"))).toEqual([])
    expect(dispose).toHaveBeenCalledOnce()
  })

  it("removes an unaccepted result and never accepts duplicate task IDs", async () => {
    const { service, request } = await fixture()
    const first = await service.run(1, request, vi.fn())
    expect((await service.run(2, request, vi.fn())).success).toBe(false)
    expect(await service.finish(1, request.requestId, false)).toBe(true)
    await expect(fs.stat(first.artifactPath!)).rejects.toThrow()
  })
})
