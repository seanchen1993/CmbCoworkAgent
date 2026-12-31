import { DatabaseSync } from "node:sqlite"
import type { IpcMain, IpcMainInvokeEvent } from "electron"
import { describe, expect, it, vi } from "vitest"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { DesignSessionStore } from "../services/design/session-store"
import { DesignRunManager } from "../services/design/run-manager"
import {
  createDesignState,
  type DesignSessionSettingsPatch
} from "../../shared/managed-design-session"
import { registerDesignSessionSettingsHandler } from "./design-session-settings"

describe("design session settings IPC", () => {
  it("authorizes the open session, validates fields, broadcasts and rejects stale writes", async () => {
    const db = new NativeSqliteAdapter(new DatabaseSync(":memory:"))
    try {
      const store = new DesignSessionStore(db)
      const publish = vi.fn()
      const manager = new DesignRunManager(store, {
        publish,
        execute: vi.fn(),
        abort: vi.fn(),
        finalize: (event) => event
      })
      for (const id of ["ds_first", "ds_second"]) {
        manager.create({
          id,
          meta: { id, title: id, createdAt: 1, updatedAt: 1 },
          state: createDesignState(),
          workspacePath: null
        })
      }
      const sender = { sender: { id: 1 } } as IpcMainInvokeEvent
      const subscribe = vi.fn((event: IpcMainInvokeEvent, id: string) => {
        if (event !== sender || id !== "ds_first") throw new Error("unsubscribed")
      })
      const handle = vi.fn<Pick<IpcMain, "handle">["handle"]>()
      registerDesignSessionSettingsHandler({ handle }, subscribe, (request) =>
        manager.patchSettings(request)
      )
      const [channel, handler] = handle.mock.calls[0]
      expect(channel).toBe("design:session-settings-patch")

      const write = (data: DesignSessionSettingsPatch) => handler(sender, data)
      const request = {
        id: "ds_first",
        expectedRevision: 0,
        patch: { outputStyle: "concise" as const }
      }
      await expect(write(request)).resolves.toMatchObject({
        settingsRevision: 1,
        settings: { outputStyle: "concise" }
      })
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: "ds_first",
          snapshot: expect.objectContaining({ settingsRevision: 1 })
        })
      )
      expect(() => write({ ...request, id: "ds_second" })).toThrow("unsubscribed")
      await expect(write(request)).rejects.toThrow("已更新")
      await expect(
        write({
          ...request,
          expectedRevision: 1,
          patch: { workspacePath: "/wrong" } as DesignSessionSettingsPatch["patch"]
        })
      ).rejects.toThrow("无效")
      expect(store.get("ds_second")?.settings?.outputStyle).toBe("default")
      expect(store.get("ds_first")?.workspacePath).toBeNull()
    } finally {
      db.close()
    }
  })
})
