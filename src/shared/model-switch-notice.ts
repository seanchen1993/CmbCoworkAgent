export const MAODOU_SWITCH_NOTICE_ID_PREFIX = "maodou-switch:"

export function isMaodouSwitchNotice(message: { id: string; role: string }): boolean {
  return message.role === "system" && message.id.startsWith(MAODOU_SWITCH_NOTICE_ID_PREFIX)
}

export function summarizeMaodouSwitchNotice(text: string): string {
  const details = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}):\d{2} · 码豆模型PRO 因(.+?)（\d+ \/ XCDZB\d+），已切换到默认模型「([\s\S]+)」继续处理。$/.exec(text)
  if (!details) return text
  const [, time, reason, modelName] = details
  return `${reason}，已切换到 ${modelName.trim()} · ${time}`
}
