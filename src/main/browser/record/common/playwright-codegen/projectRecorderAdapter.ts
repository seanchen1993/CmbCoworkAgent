// 项目适配器：对外暴露 Playwright 录制器源码副本，避免把 Electron 控制台桥接逻辑混入上游源码。
export interface PlaywrightRecorderSourceBundle {
  injectedScriptSource: string
  pollingRecorderSource: string
}

export function getPlaywrightRecorderSourceBundle(): PlaywrightRecorderSourceBundle {
  // The production build copies these CommonJS sources alongside the main bundle.
  return {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    injectedScriptSource: require("./generated/injectedScriptSource.js").source,
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    pollingRecorderSource: require("./generated/pollingRecorderSource.js").source
  }
}
