export const CANVAS_API = {
  create: "design:canvas-create",
  attach: "design:canvas-attach",
  setViewport: "design:canvas-set-viewport",
  flush: "design:canvas-flush",
  detach: "design:canvas-detach",
  preview: "design:canvas-preview",
  history: "design:canvas-history",
  stageImport: "design:canvas-stage-import",
  commitImport: "design:canvas-commit-import",
  cancelJob: "design:canvas-cancel-job",
  stageDomImport: "design:canvas-stage-dom-import",
  renderDomImport: "design:canvas-render-dom-import",
  commitDomImport: "design:canvas-commit-dom-import",
  cancelDomImport: "design:canvas-cancel-dom-import",
  domImportProgress: "design:canvas-dom-import-progress",
  status: "design:canvas-status",
  jobProgress: "design:canvas-job-progress"
} as const
