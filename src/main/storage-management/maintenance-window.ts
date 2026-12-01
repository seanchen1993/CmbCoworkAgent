import { BrowserWindow, dialog } from "electron"

type Runner = (
  signal: AbortSignal,
  progress: (message: string, fraction?: number) => void
) => Promise<void>

/** Maintenance runs before the normal IPC bridge or business renderer is loaded. */
export async function showStorageMaintenance(
  run: Runner,
  cancel: () => Promise<unknown>
): Promise<void> {
  const win = new BrowserWindow({
    title: "数据迁移",
    width: 460,
    height: 230,
    resizable: false,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false
    }
  })
  const controller = new AbortController()
  let finishing = false
  let asking = false
  const ask = async () => {
    if (asking || finishing || controller.signal.aborted) return
    asking = true
    try {
      const choice = await dialog.showMessageBox(win, {
        type: "question",
        message: "撤回本次迁移？",
        detail: "应用将保留原数据。进入最终提交阶段后将继续完成切换。",
        buttons: ["继续迁移", "撤回迁移"],
        defaultId: 0,
        cancelId: 0
      })
      if (!finishing && choice.response === 1) controller.abort()
    } finally {
      asking = false
    }
  }
  win.on("close", (event) => {
    if (!finishing) {
      event.preventDefault()
      void ask()
    }
  })
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  win.webContents.on("will-navigate", (event, url) => {
    event.preventDefault()
    if (url === "https://storage.invalid/cancel") void ask()
  })
  const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>body{margin:24px;font:15px system-ui;color:#202832}h1{font-size:20px}a{color:#16549b}
progress{width:100%;height:8px}p{overflow-wrap:anywhere}</style><title>数据迁移</title></head>
<body><h1>正在迁移应用数据</h1><progress></progress><p role="status">正在准备…</p>
<a href="https://storage.invalid/cancel">撤回迁移</a></body></html>`
  try {
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(page))
    win.show()
    win.setProgressBar(2)
    let lastMessage = ""
    await run(controller.signal, (message, fraction) => {
      if (win.isDestroyed() || message === lastMessage) return
      lastMessage = message
      // The worker limits file count updates. Always show a new phase, even when it follows
      // the preceding update immediately and will take a long time to finish.
      win.setProgressBar(fraction ?? 2)
      void win.webContents
        .executeJavaScript(
          `document.querySelector('[role=status]').textContent = ${JSON.stringify(message)}
          document.querySelector('progress').${
            fraction === undefined
              ? 'removeAttribute("value")'
              : `value = ${JSON.stringify(fraction)}`
          }`
        )
        .catch(() => undefined)
    }).catch(async (error) => {
      if (!controller.signal.aborted) throw error
      await cancel()
    })
  } finally {
    finishing = true
    if (!win.isDestroyed()) {
      win.setProgressBar(-1)
      // Keep a (hidden) native window while the caller presents recovery or relaunches.
      // Destroying the last window here lets Electron quit before a recovery decision.
      win.hide()
    }
  }
}
