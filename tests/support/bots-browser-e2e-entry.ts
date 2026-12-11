export { startElectronBotBrowser } from "../../src/main/bots/electron-browser-engine"
export { setAppQuitting } from "../../src/main/app-tray"
export { BotBrowserService } from "../../src/main/bots/browser"

export { BrowserService } from "../../src/main/browser/core/browser-service"
export { syncBotBrowserProfile } from "../../src/main/bots/browser-profile"

export { BotBrowserWindow } from "../../src/main/bots/browser-host-window"
export { showBotBrowserWindow } from "../../src/main/bots/browser-window-focus"
export { createBotBrowserTools, createBotDeliveryTools } from "../../src/main/bots/tools"
export { deliverBotImFile } from "../../src/main/services/im/bot-file-delivery"
export { ImGatewayWsClient } from "../../src/main/services/im/gateway-ws-client"
export { startDevZhaohu } from "../../scripts/dev-zhaohu"

export { ElectronPageScope } from "../../src/main/browser/cdp/electron-page-scope"
export { listenWorkbenchBrowser } from "../../src/main/browser/cdp/workbench-server"
export { configureBrowserCdpEndpoint, workbenchCdpUrl } from "../../src/main/browser/cdp/browser-cdp"
export { setGlobalBrowserService } from "../../src/main/browser/core/browser-service-registry"
export { executeRecordingScriptInBuiltinBrowser, disposeSharedBrowserScriptExecutionConnection } from "../../src/main/browser/record/common/browser-script-execution-service"
