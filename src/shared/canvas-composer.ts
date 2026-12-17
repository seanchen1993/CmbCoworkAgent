export function canvasComposerPrompt(draft: {
  inputValue: string
  attachedFiles?: readonly unknown[] | null
  attachedCanvasImages?: readonly unknown[] | null
  attachedImage?: unknown
}): string {
  return (
    draft.inputValue.trim() ||
    (draft.attachedFiles?.length
      ? "请根据所附需求文档在画布上起稿。"
      : draft.attachedCanvasImages?.length
        ? "请将所附画布图片放到当前画布的合适位置。"
        : draft.attachedImage
          ? "请参考截图在画布上起稿。"
          : "")
  )
}
