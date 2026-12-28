export const DESIGN_CANVAS_CHANNELS = {
  ready: "design:canvas-editor-ready",
  command: "design:canvas-editor-command",
  result: "design:canvas-editor-result",
  cancel: "design:canvas-editor-cancel",
  change: "design:canvas-editor-change",
  themeRequest: "design:canvas-editor-theme-request",
  themeUpdate: "design:canvas-editor-theme-update",
  fontRequest: "design:canvas-editor-font-request",
  fontResult: "design:canvas-editor-font-result",
  pluginState: "design:canvas-plugin-state",
  pluginOpenManager: "design:canvas-plugin-open-manager",
  pluginModalVisibility: "design:canvas-plugin-modal-visibility",
  pluginIncarnation: "design:canvas-plugin-incarnation",
  requestPreviewMode: "design:canvas-editor-request-preview-mode"
} as const
