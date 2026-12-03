import { activeMainProof } from "./main-database-proof"
import { CLEAN_MAIN_RECEIPT, takeCleanMainReceipt } from "../db/clean-main-database"
import { createRequire } from "node:module"
import { app, dialog } from "electron"
import { lstatSync, opendirSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  assertSeparateFromStorageControl,
  acknowledgeInitialMain,
  bindIndependentSession,
  equalStoragePaths,
  finishStorageRegistration,
  getDefaultStorageRoot,
  getStorageControlDir,
  getStorageLocation,
  hasPendingStorageRegistration,
  identifyRecoveryDirectory,
  needsStorageLocationRepair,
  repairStorageLocation,
  registerFirstStorageRoot,
  storageRecoveryRoot,
  validateIndependentRoot
} from "./location"
import { acquireRootLease, acquireStorageLease, DESKTOP_ROOT_LEASE } from "./desktop-lease"
import {
  adoptFirstSelectedDatabase,
  initializeFirstSelectedDatabase,
  preflightExistingMainDatabase
} from "../db/native-sqlite-adapter"

import { assertOutsideInstallation } from "./installation-paths"

const loadEntry = createRequire(__filename)
let ownsControlLease = false

function hasFile(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

function newDefaultInstallation(): boolean {
  const root = getDefaultStorageRoot()
  if (!hasFile(root)) return true
  const entries = opendirSync(root)
  try {
    let entry
    while ((entry = entries.readSync())) {
      if (entry.name !== "browser-native-host" && entry.name !== DESKTOP_ROOT_LEASE) return false
    }
    return true
  } finally {
    entries.closeSync()
  }
}

function restart(): void {
  app.relaunch()
  app.exit(0)
}

async function recovery(message: string, cancellable: boolean | (() => Promise<unknown>) = false): Promise<void> {
  await app.whenReady()
  const registered = storageRecoveryRoot()
  const canLocate = registered && !process.env.CMB_COWORK_AGENT_HOME?.trim()
  const canIsolate = !process.env.CMB_COWORK_AGENT_HOME?.trim() && !cancellable
  const options = [
    "重试",
    ...(cancellable ? ["撤回未提交的迁移"] : []),
    ...(canLocate ? ["定位原数据目录"] : []),
    ...(canIsolate ? ["使用独立新数据"] : []),
    "退出"
  ]
  const { response } = await dialog.showMessageBox({
    type: "warning",
    title: "数据存储恢复",
    message: "应用尚未打开业务数据。",
    detail: registered ? `${message}\n已登记位置：${registered}` : message,
    buttons: options,
    cancelId: options.length - 1,
    defaultId: 0,
    noLink: true
  })
  if (response === 0) return restart()
  try {
    if (options[response] === "撤回未提交的迁移") {
      const { cancelStorageMigration } = await import("../storage-migration")
      if (typeof cancellable === "function") await cancellable()
      else await cancelStorageMigration()
      return restart()
    }
    if (options[response] === "定位原数据目录") {
      const pick = await dialog.showOpenDialog({
        title: "选择原数据目录",
        properties: ["openDirectory"]
      })
      if (!pick.canceled && pick.filePaths[0]) {
        const original = identifyRecoveryDirectory(pick.filePaths[0])
        if (equalStoragePaths(original, pick.filePaths[0])) {
          if (needsStorageLocationRepair()) {
            const release = ownsControlLease
              ? undefined
              : acquireStorageLease(
                  {
                    root: getDefaultStorageRoot(),
                    source: "default",
                    generation: 0,
                    allowLegacyHomeReads: false
                  },
                  false
                )
            try {
              repairStorageLocation(pick.filePaths[0])
            } finally {
              release?.()
            }
          }
          return restart()
        }
        return recovery(
          `已找到原数据卷。为保留历史绝对路径，请将该卷恢复到 ${original} 后重试。`,
          cancellable
        )
      }
      return recovery(message, cancellable)
    }
    if (options[response] === "使用独立新数据") {
      const pick = await dialog.showOpenDialog({
        title: "本次启动使用独立新数据的父目录",
        properties: ["openDirectory", "createDirectory"]
      })
      if (pick.canceled || !pick.filePaths[0]) return recovery(message)
      const { createPrivateDataDirectory, validateLocalStorageParent } =
        await import("../storage-migration/filesystem")
      const root = join(await validateLocalStorageParent(pick.filePaths[0]), "CmbCoworkAgentData")
      validateIndependentRoot(root)
      const confirmed = await dialog.showMessageBox({
        type: "question",
        title: "独立启动",
        message: "为本次启动创建新的空数据目录？",
        detail: `${root}\n下次从原快捷方式启动时仍会使用已登记目录。`,
        buttons: ["返回", "创建并启动"],
        cancelId: 0,
        defaultId: 0
      })
      if (!confirmed.response) return recovery(message)
      await createPrivateDataDirectory(root)
      bindIndependentSession(root)
      return restart()
    }
  } catch (error) {
    return recovery(error instanceof Error ? error.message : String(error), cancellable)
  }
  app.exit(0)
}

/** A last-moment failure opening the verified database still takes the restricted recovery path. */
export function showStorageStartupRecovery(error: unknown): Promise<void> {
  return recovery(error instanceof Error ? error.message : String(error))
}

async function selectFirstRoot(): Promise<void> {
  await app.whenReady()
  const fallback = getDefaultStorageRoot()
  const { response } = await dialog.showMessageBox({
    title: "应用数据位置",
    type: "question",
    message: "选择会话、附件和应用数据库的保存位置",
    detail: `默认位置：${fallback}\n也可以选择其他本地固定磁盘。稍后可在设置中更改。`,
    buttons: ["使用默认位置", "选择其他位置", "退出"],
    cancelId: 2,
    defaultId: 0,
    noLink: true
  })
  if (response === 2) {
    app.exit(0)
    return
  }
  const { assertSeparateStorageRoots, createPrivateDataDirectory, validateLocalStorageParent } =
    await import("../storage-migration/filesystem")
  let root = fallback
  if (response === 1) {
    const picker = await dialog.showOpenDialog({
      title: "选择应用数据的父目录",
      properties: ["openDirectory", "createDirectory"]
    })
    if (picker.canceled || !picker.filePaths.length) {
      app.exit(0)
      return
    }
    root = join(await validateLocalStorageParent(picker.filePaths[0]), "CmbCoworkAgentData")
    assertSeparateStorageRoots(fallback, root, getStorageControlDir())
  } else {
    await validateLocalStorageParent(hasFile(root) ? root : dirname(root))
  }
  assertOutsideInstallation(root)
  assertSeparateFromStorageControl(root)
  if (!newDefaultInstallation()) throw new Error("原目录已出现应用数据，请重新启动并使用迁移向导。")
  if (response === 1 || !hasFile(root)) await createPrivateDataDirectory(root)
  process.once("exit", acquireRootLease(root))
  if (!newDefaultInstallation()) throw new Error("原目录已出现应用数据，请重新启动。")
  registerFirstStorageRoot(root, initializeFirstSelectedDatabase)
  restart()
}

/** Keep the ordinary path synchronous so Chromium switches are configured before ready.
 * Only first-run and maintenance enter async UI, then relaunch without loading application.js. */
export function startWindowsDesktop(loadApplication: () => void): void {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }
  try {
    if (hasPendingStorageRegistration()) {
      const release = acquireStorageLease(
        {
          root: getDefaultStorageRoot(),
          source: "default",
          generation: 0,
          allowLegacyHomeReads: false
        },
        false
      )
      process.once("exit", release)
      ownsControlLease = true
      finishStorageRegistration(initializeFirstSelectedDatabase)
      restart()
      return
    }
    const location = getStorageLocation()
    const firstRun = location.source === "default" && newDefaultInstallation()
    const release = acquireStorageLease(location, !firstRun)
    ownsControlLease = location.source !== "environment"
    process.once("exit", release)
    const locked = getStorageLocation()
    if (
      location.source !== locked.source ||
      !equalStoragePaths(location.root, locked.root) ||
      location.generation !== locked.generation ||
      location.lastTransactionId !== locked.lastTransactionId
    ) {
      throw new Error("数据定位在启动时发生变化，请重试。")
    }
    const journal = join(getStorageControlDir(), "migration.json")
    if (hasFile(journal)) {
      const maintenance = loadEntry(
        "./storage-maintenance.js"
      ) as typeof import("../storage-migration")
      if (maintenance.hasPendingStorageMigration()) {
        if (locked.source === "environment")
          throw new Error("有尚未完成的迁移，请从原部署环境启动恢复。")
        void app
          .whenReady()
          .then(async () => {
            const { showStorageMaintenance } = await import("./maintenance-window")
            await showStorageMaintenance(
              maintenance.runPendingStorageMigration,
              maintenance.cancelStorageMigration
            )
            const { warning } = maintenance.getStorageMigrationStatus()
            if (warning)
              await dialog.showMessageBox({
                type: "warning",
                title: "数据迁移已完成",
                message: warning,
                buttons: ["继续启动"]
              })
          })
          .then(restart)
          .catch((error: unknown) =>
            recovery(error instanceof Error ? error.message : String(error), true)
          )
        return
      }
    }
    if (locked.threadRegistryId) {
      const selective = loadEntry("./thread-transfer.js") as typeof import("../thread-storage/transfer")
      selective.verifyThreadStorageRegistry(locked.root)
      if (selective.hasPendingThreadTransfer(locked.root)) {
        if (locked.source === "environment") throw new Error("请从原桌面部署恢复会话迁移")
        const cancel = () => selective.cancelPendingThreadTransfer(locked.root)
        void app.whenReady().then(async () => {
          const { showStorageMaintenance } = await import("./maintenance-window")
          await showStorageMaintenance((signal, progress) =>
            selective.runPendingThreadTransfer(locked.root, progress, signal), cancel)
        }).then(restart).catch((error: unknown) =>
          recovery(error instanceof Error ? error.message : String(error), cancel))
        return
      }
    }
    if (firstRun && newDefaultInstallation()) {
      void selectFirstRoot().catch((error: unknown) =>
        recovery(error instanceof Error ? error.message : String(error))
      )
      return
    }
    if (firstRun) throw new Error("原数据目录已变化，请重新启动。")
    let proof = activeMainProof(locked)
    if (locked.generation === 1 && locked.datasetId && !proof) {
      proof = adoptFirstSelectedDatabase(locked.root, locked.datasetId)
      acknowledgeInitialMain(locked)
    }
    if (proof) {
      const receipt = takeCleanMainReceipt(join(getStorageControlDir(), CLEAN_MAIN_RECEIPT))
      preflightExistingMainDatabase(join(locked.root, "cmbcoworkagent.sqlite"), proof, receipt)
    }
  } catch (error) {
    void recovery(error instanceof Error ? error.message : String(error))
    return
  }
  loadApplication()
}
