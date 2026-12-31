/** Verify the dispatch target, never infer an action or select a skill from prose.
 * The host strips attachments and reply context before checking both versions of the request. */
export function requestedBotSkill(text: string, name?: string): string {
  if (!name) throw new Error("请提供本次用户明确要求执行的技能名称。未指定技能时请使用普通任务工具。")
  const request = text.replace(/^\s*>\s?.*$/gm, "").replace(/```[\s\S]*?(?:```|$)/g, "")
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  if (!new RegExp("(?<![\\w./\\\\-])" + escaped + "(?![\\w./\\\\-])", "u").test(request))
    throw new Error("本次请求正文中没有这个完整的技能名称，请确认后再交办。")
  return name
}
