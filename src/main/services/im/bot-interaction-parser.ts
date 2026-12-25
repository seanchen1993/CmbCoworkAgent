/** Admission and command handling must agree on which messages can never start a model turn. */
export function parseBotInteractionCommand(text: string) {
  return text.trim().match(/^\/(回答|批准|拒绝|门禁批准|门禁拒绝|文字模式|停止托管运行|在当前会话继续托管|开启新会话继续托管)(?:\s+([\s\S]*))?$/u)
}
