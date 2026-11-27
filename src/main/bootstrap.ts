import { createRequire } from "node:module"
import { app } from "electron"
import {
  isBrowserNativeMessagingHostLaunch,
  runBrowserNativeMessagingHost
} from "./browser/chrome/browser-native-messaging-host"

const loadEntry = createRequire(__filename)

// Dedicated helpers never open the desktop profile, prompt on first run or take its lease.
if (process.argv.includes("--cmb-bot-browser-host")) {
  loadEntry("./bot-browser-host.js")
} else if (isBrowserNativeMessagingHostLaunch()) {
  void runBrowserNativeMessagingHost().then(
    () => app.exit(process.exitCode ? 1 : 0),
    (error) => {
      process.stderr.write(`[CmbBrowserNativeHost] ${String(error)}\n`)
      app.exit(1)
    }
  )
} else if (process.platform === "win32") {
  const { startWindowsDesktop } = loadEntry(
    "./windows-storage-startup.js"
  ) as typeof import("./storage-management/startup")
  startWindowsDesktop(() => loadEntry("./application.js"))
} else {
  loadEntry("./application.js")
}
