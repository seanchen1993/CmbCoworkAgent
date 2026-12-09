import { dialog, type BrowserWindow } from "electron"
import { writeFile, rename, rm } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { basename } from "node:path"
import type { BotPackageExport } from "../../shared/bots/templates"
import type { LocalBotHost } from "../bots/host"
import * as library from "../bots/template-library"
import { marketItem, listMarket, removeMarket } from "../bots/template-market"

const browsers = new WeakMap<BrowserWindow, ReturnType<typeof library.createTemplateBrowser>>()
const assetsByWindow = new WeakMap<BrowserWindow, Map<string, string>>()
const filter = [{ name: "Bot 模板", extensions: ["zip"] }]
export function templateOperations(host: LocalBotHost, window: BrowserWindow) {
  let browser = browsers.get(window)
  if (!browser) {
    browser = library.createTemplateBrowser()
    browsers.set(window, browser)
    const { release } = browser
    window.once("closed", () => release())
    window.webContents.on("render-process-gone", () => release())
  }
  const previews = browser
  let assets = assetsByWindow.get(window)
  if (!assets) {
    assets = new Map()
    assetsByWindow.set(window, assets)
  }
  const chosen = assets
  return {
    choices: (id: string) => library.choices(host, id),
    catalog: (id: string) => library.scopedCatalog(host.getBot(id)),
    async chooseAssets() {
      const { filePaths } = await dialog.showOpenDialog(window, {
        title: "选择随模板分享的资料",
        properties: ["openFile", "multiSelections"]
      })
      if (filePaths.length > 200) throw new Error("每份模板最多可以选择 200 份资料，请减少选择")
      const idsByPath = new Map(Array.from(chosen, ([id, path]) => [path, id]))
      return filePaths.map((path) => {
        const id = idsByPath.get(path) ?? randomUUID()
        chosen.set(id, path)
        return { id, name: basename(path), selected: true }
      })
    },
    async reviewExport(input: BotPackageExport) {
      const { digest, files, connections } = await library.makePackage(host, input, chosen)
      return { digest, files, connections }
    },
    async exportZip(input: BotPackageExport) {
      const { bytes, manifest } = await library.makePackage(host, input, chosen)
      const { filePath } = await dialog.showSaveDialog(window, {
        title: "保存 Bot 模板",
        filters: filter,
        defaultPath: manifest.template.key + "-" + manifest.template.version + ".zip"
      })
      if (!filePath) return false
      const tmp = filePath + "." + randomUUID() + ".tmp"
      try {
        await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 })
        await rename(tmp, filePath)
      } finally {
        await rm(tmp, { force: true })
      }
      return true
    },
    async chooseZip() {
      const { filePaths } = await dialog.showOpenDialog(window, {
        title: "打开 Bot 模板",
        filters: filter,
        properties: ["openFile"]
      })
      return filePaths[0] ? previews.local(filePaths[0]) : null
    },
    install: (id: string, connections?: Record<string, string>, changes?: string[]) =>
      library.install(host, id, connections, changes),
    discard: (id: string) => library.discard(host, id),
    pending: library.pending,
    configure: previews.configure,
    refreshPreview: previews.refresh,
    releasePreview: previews.release,
    list: listMarket,
    download: (item: unknown) => previews.market(marketItem.parse(item)),
    publish: (input: BotPackageExport, update: boolean) =>
      library.publishPackage(host, input, chosen, update === true),
    remove: removeMarket
  }
}
