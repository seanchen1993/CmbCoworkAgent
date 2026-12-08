import { app, BrowserWindow, dialog, type IpcMain, type IpcMainInvokeEvent } from "electron"
import { join } from "node:path"
import { getStorageLocation } from "../storage-management/location"
import { activeManagedStorageMoves } from "../storage-migration/managed-paths"

export function registerStorageManagement(
  ipc: IpcMain,
  trusted: (event: IpcMainInvokeEvent) => boolean,
  busy: () => boolean | string,
  restart: () => void
): void {
  let scanner: AbortController | undefined
  let exclusive = false
  const requireIdle = (fallback: string) => {
    const blocker = busy()
    if (blocker) throw new Error(typeof blocker === "string" ? blocker : fallback)
  }
  const owner = (event: IpcMainInvokeEvent) => {
    if (!trusted(event)) throw new Error("请在桌面设置窗口管理存储")
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || window.isDestroyed()) throw new Error("设置窗口已关闭")
    return window
  }
  const run = async <T>(event: IpcMainInvokeEvent, work: () => Promise<T>): Promise<T> => {
    owner(event)
    if (exclusive) throw new Error("已有存储操作正在进行")
    exclusive = true
    try {
      return await work()
    } finally {
      exclusive = false
    }
  }
  const confirm = async (
    event: IpcMainInvokeEvent,
    message: string,
    detail: string,
    action: string
  ) => {
    const result = await dialog.showMessageBox(owner(event), {
      type: "question",
      message,
      detail,
      buttons: ["取消", action],
      cancelId: 0,
      defaultId: 0
    })
    owner(event)
    return result.response === 1
  }

  // Queued messages and Bot drafts use the active dataset's retired roots at hydration.
  ipc.on("storage:managedMoves", (event) => {
    event.returnValue = trusted(event) ? activeManagedStorageMoves() : []
  })
  ipc.handle("storage:state", async (event) => {
    owner(event)
    const { root, source } = getStorageLocation()
    const { getStorageMigrationStatus, getReleasableStorageCopies } =
      await import("../storage-migration")
    return {
      root,
      source,
      windows: process.platform === "win32",
      profile: app.getPath("userData"),
      temporary: app.getPath("temp"),
      oldCopies: await getReleasableStorageCopies(),
      migration: await getStorageMigrationStatus()
    }
  })
  ipc.handle("storage:scan", async (event) => {
    owner(event)
    if (scanner) throw new Error("已有容量统计正在运行")
    const current = new AbortController()
    scanner = current
    const cancel = () => current.abort()
    event.sender.once("destroyed", cancel)
    try {
      const { scanStorageUsage } = await import("../storage-usage")
      return await scanStorageUsage(getStorageLocation().root, {
        signal: current.signal,
        traceRoot: process.env.CMB_COWORK_TRACES_DIR,
        historicalStores: true
      })
    } finally {
      scanner = undefined
      event.sender.removeListener("destroyed", cancel)
    }
  })
  ipc.handle("storage:cancelScan", (event) => {
    owner(event)
    scanner?.abort()
  })
  ipc.handle("storage:previewCleanup", async (event) =>
    run(event, async () => {
      const { previewGitArchiveCleanup } = await import("../storage-usage")
      return previewGitArchiveCleanup(getStorageLocation().root)
    })
  )
  ipc.handle("storage:clean", async (event, token: unknown) =>
    run(event, async () => {
      if (typeof token !== "string" || token.length > 128) throw new Error("清理预览已失效")
      if (
        !(await confirm(
          event,
          "清理预览中的 Git 终态归档？",
          "待处理事件和会话数据会保留。",
          "清理归档"
        ))
      )
        return null
      const { applyGitArchiveCleanup } = await import("../storage-usage")
      return applyGitArchiveCleanup(getStorageLocation().root, token)
    })
  )
  function selectedPrimary() {
    const location = getStorageLocation()
    if (process.platform !== "win32" || location.source === "environment")
      throw new Error("当前部署由外部管理数据位置")
    return location.root
  }
  const requireAvailable = async (primary: string) => {
    requireIdle("请先结束正在进行的任务或更新")
    const { hasPendingStorageMigration } = await import("../storage-migration")
    const { hasPendingThreadTransfer } = await import("../thread-storage/transfer")
    if (hasPendingStorageMigration() || hasPendingThreadTransfer(primary))
      throw new Error("请先完成待执行的迁移")
  }
  ipc.handle("storage:threadLibraries", async (event) => {
    owner(event)
    const primary = selectedPrimary()
    const { threadStorageLibraryState } = await import("../thread-storage/routes")
    const { listAbandonedThreadTransfers, listRetainedThreadCopies } =
      await import("../thread-storage/transfer")
    const state = threadStorageLibraryState(primary)
    const roots = [primary, ...state.libraries.filter((lib) => lib.online).map((lib) => lib.root)]
    return {
      ...state,
      abandoned: await listAbandonedThreadTransfers(primary),
      retainedCopies: await listRetainedThreadCopies(roots)
    }
  })
  ipc.handle("storage:registerLibrary", (event) =>
    run(event, async () => {
      const primary = selectedPrimary()
      const picked = await dialog.showOpenDialog(owner(event), {
        title: "选择用于存放会话的父目录",
        properties: ["openDirectory", "createDirectory"]
      })
      if (picked.canceled || !picked.filePaths[0]) return
      await requireAvailable(primary)
      const { assertUpdateAllowsStorageMigration } = await import("../updater")
      await assertUpdateAllowsStorageMigration()
      const { ensureStorageDataset } = await import("../storage-management/location")
      const { claimRunningMainDatabase } = await import("../db/native-sqlite-adapter")
      const { getDb } = await import("../db")
      const { registerThreadLibrary } = await import("../thread-storage/routes")
      owner(event)
      ensureStorageDataset((root) => claimRunningMainDatabase(getDb(), root))
      await registerThreadLibrary(primary, picked.filePaths[0])
    })
  )
  ipc.handle("storage:defaultLibrary", (event, root: unknown) =>
    run(event, async () => {
      const primary = selectedPrimary()
      if (typeof root !== "string") throw new Error("请选择已经登记的会话库")
      await requireAvailable(primary)
      const { setDefaultThreadStorage } = await import("../thread-storage/routes")
      setDefaultThreadStorage(primary, root)
    })
  )
  ipc.handle("storage:cleanThreadReceipt", (event, id: unknown) =>
    run(event, async () => {
      const primary = selectedPrimary()
      if (typeof id !== "string") throw new Error("无效的迁移凭据")
      await requireAvailable(primary)
      const { cleanAbandonedThreadTransfer } = await import("../thread-storage/transfer")
      await cleanAbandonedThreadTransfer(primary, id)
    })
  )
  ipc.handle("storage:keepThreadCopies", (event, id: unknown) =>
    run(event, async () => {
      const primary = selectedPrimary()
      if (typeof id !== "string") throw new Error("迁移凭据无效")
      await requireAvailable(primary)
      const { listAbandonedThreadTransfers, keepTransferredSourceCopies } =
        await import("../thread-storage/transfer")
      const receipt = (await listAbandonedThreadTransfers(primary)).find(
        (row) => row.id === id && row.kind === "source"
      )
      if (!receipt) throw new Error("未找到待清理的旧副本")
      if (
        await confirm(
          event,
          "保留旧副本并结束本次清理？",
          "旧文件将继续占用 " +
            receipt.sources.join("、") +
            " 的空间。以后可自行归档或删除这些旧文件。应用将停止尝试清理本批副本。",
          "保留旧副本"
        )
      )
        await keepTransferredSourceCopies(primary, id)
    })
  )
  ipc.handle("storage:listThreadStorage", (event) =>
    run(event, async () => {
      const primary = selectedPrimary()
      const { listThreadStorageOwners } = await import("../thread-storage/owners")
      const { estimateThreadStorage } = await import("../thread-storage/usage")
      return estimateThreadStorage(primary, await listThreadStorageOwners(primary))
    })
  )
  ipc.handle("storage:moveThreads", (event, ids: unknown, target: unknown) =>
    run(event, async () => {
      const primary = selectedPrimary()
      if (
        typeof target !== "string" ||
        !Array.isArray(ids) ||
        !ids.length ||
        ids.some((id) => typeof id !== "string") ||
        new Set(ids).size !== ids.length
      )
        throw new Error("请选择要移动的会话及目标库")
      const { listThreadStorageOwners } = await import("../thread-storage/owners")
      const transfer = await import("../thread-storage/transfer")
      const { assertUpdateAllowsStorageMigration } = await import("../updater")
      const selected = async () => {
        const owners = new Map((await listThreadStorageOwners(primary)).map((o) => [o.id, o]))
        return ids.map((id) => {
          const row = owners.get(id)
          if (!row || row.blocker) throw new Error(row?.blocker || "所选会话已不存在")
          return row
        })
      }
      await requireAvailable(primary)
      await assertUpdateAllowsStorageMigration()
      const rows = await selected()
      const report = await transfer.previewThreadTransfer(primary, rows, target)
      const mib = (bytes: number) =>
        (bytes / 1024 ** 2).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " MiB"
      if (
        !(await confirm(
          event,
          "重启并移动所选会话文件？",
          `目标：${target}\n${report.threads} 个会话，${report.files} 个文件，共 ${mib(report.bytes)}。核验后预计释放 ${mib(report.reclaimableBytes)}。主库中的消息和共享文件保存在原处。`,
          "重启并移动"
        ))
      )
        return
      await requireAvailable(primary)
      const fresh = await selected()
      if (JSON.stringify(rows) !== JSON.stringify(fresh))
        throw new Error("会话归属发生变化，请重新预览")
      await transfer.prepareThreadTransfer(primary, fresh, target)
      try {
        await assertUpdateAllowsStorageMigration()
        requireIdle("有新任务开始，请稍后重试")
        owner(event)
        restart()
      } catch (error) {
        await transfer.cancelPendingThreadTransfer(primary)
        throw error
      }
    })
  )
  ipc.handle("storage:move", async (event) =>
    run(event, async () => {
      if (process.platform !== "win32" || getStorageLocation().source === "environment") {
        throw new Error("当前部署由外部管理数据位置")
      }
      requireIdle("请先结束正在进行的任务或更新")
      const picked = await dialog.showOpenDialog(owner(event), {
        title: "选择应用数据的父目录",
        properties: ["openDirectory", "createDirectory"]
      })
      if (picked.canceled || !picked.filePaths[0]) return
      const { assertUpdateAllowsStorageMigration } = await import("../updater")
      await assertUpdateAllowsStorageMigration()
      const { scanStorageUsage, diskFreeBytes } = await import("../storage-usage")
      const { validateLocalStorageParent, exists } = await import("../storage-migration/filesystem")
      const parent = await validateLocalStorageParent(picked.filePaths[0])
      const root = getStorageLocation().root
      const target = join(parent, "CmbCoworkAgentData")
      const migration = await import("../storage-migration")
      migration.assertMigrationTargetPlacement(root, target)
      if (await exists(target)) throw new Error("目标专用目录已存在，请选择其他父目录")
      const [report, free] = await Promise.all([
        scanStorageUsage(root, { migrationOnly: true }),
        diskFreeBytes(parent)
      ])
      if (report.worktreeBlocker) throw new Error("请先完成或保全工作树：" + report.worktreeBlocker)
      const budget = report.logicalBytes + report.largestFileBytes + 32 * 1024 * 1024
      const mib = (bytes: number) => Math.ceil(bytes / 1024 ** 2).toLocaleString("zh-CN") + " MiB"
      if (free === null || free < budget)
        throw new Error("目标卷至少需要 " + mib(budget) + " 可用空间")
      if (
        !(await confirm(
          event,
          "重启并迁移应用数据？",
          `源位置：${root}\n目标位置：${target}\n预计复制 ${mib(report.logicalBytes)}，含预留需要 ${mib(budget)}，目标可用 ${mib(free)}。旧副本保留到你确认释放。迁入工作区的历史文件差异仍可查看，迁移前的编辑无法再一键撤销。迁移期间到期的托管预约可能被标记为错过。`,
          "重启并迁移"
        ))
      )
        return
      requireIdle("有任务正在运行，请稍后重试")
      const { getDb } = await import("../db")
      const { claimRunningMainDatabase } = await import("../db/native-sqlite-adapter")
      await migration.prepareStorageMigration(parent, (root) =>
        claimRunningMainDatabase(getDb(), root)
      )
      try {
        await assertUpdateAllowsStorageMigration()
        owner(event)
        requireIdle("有新任务开始，请稍后重试")
      } catch (error) {
        await migration.cancelStorageMigration()
        throw error
      }
      restart()
    })
  )
  ipc.handle("storage:cancelMove", async (event) =>
    run(event, async () => {
      const migration = await import("../storage-migration")
      await migration.cancelStorageMigration()
    })
  )
  ipc.handle("storage:release", async (event, id: unknown) =>
    run(event, async () => {
      const migration = await import("../storage-migration")
      if (typeof id !== "string") throw new Error("旧副本凭据无效")
      const copy = (await migration.getReleasableStorageCopies()).find((row) => row.id === id)
      const source = copy?.source
      if (
        !source ||
        !(await confirm(
          event,
          "释放迁移前的旧副本？",
          `请先验证历史会话和附件。仅清理 ${source} 中经核验的旧数据。`,
          "释放旧副本"
        ))
      )
        return null
      return migration.releasePreviousStorage(id)
    })
  )
}
