export type DesignConversationIntent = "modify" | "read_only" | "ambiguous"

const POSITIVE_EDIT_PATTERNS = [
  /^(?:修改|调整|编辑|新增|添加|删除|移除|去掉|加上|实现|支持|优化|重做|设计|生成)(?!了|过|哪些|什么)/i,
  /(?:请|帮我)\s*(?:修改|调整|编辑|新增|添加|删除|移除|去掉|加上|实现|支持|优化|重做|设计|生成)/i,
  /(?:请|帮我|把|将|给我|需要|希望|让).{0,32}(?:改成|改为|替换成|换成|增加一个|新增一个|加上|去掉|删除掉)(?!了|过|什么|哪些)/i,
  /^\s*(?:please\s+)?(?:change|edit|modify|update|add|remove|delete|redesign|implement|build)\b/i,
  /\b(?:please|help me)\s+(?:change|edit|modify|update|add|remove|delete|redesign|implement|build)\b/i,
  /\b(?:change|edit|modify|update|add|remove|delete)\s+(?:the|this|that|it|my|our|a|an)\b/i
] as const

const NO_EDIT_PROHIBITION_PATTERNS = [
  /(?:不要|无需|不用|别|勿)(?:把)?[^，,。；;!?？]{0,32}(?:修改|改动|编辑|写入|保存|更新|改[^，,。；;!?？\s]{0,8})/i,
  /\b(?:do not|don't|dont|never)\s+(?:modify|change|edit|update|write|save|make|turn|set)\b[^,.;!?？]{0,40}/i
] as const

const READ_ONLY_PATTERNS = [
  /(?:都改了哪些地方|改了什么|哪里变了|修改了哪些|哪些地方被改|请说明修改|告诉我改动|变更记录)/i,
  /(?:只|仅仅?|仅需|请|帮我).{0,12}(?:回答|说明|告诉|解释|列出|总结).{0,40}(?:页面|设计|改动|修改|原因|状态|为什么|去掉|加上|边框|颜色|字号)?/i,
  /(?:刚才|之前|刚刚).{0,20}(?:加上|添加|新增|去掉|删除|移除)了?什么/i,
  /(?:为什么|为何|怎么会|原因).{0,40}(?:换行|溢出|变化|改变|变了|出现|去掉|删除|移除|加上|添加)/i,
  /(?:字号|字体大小|色值|颜色值|间距|尺寸|宽度|高度).{0,20}(?:是|多少|分别)/i,
  /\b(?:what changed|what did you change|where did you change|why did .*wrap|what(?:'s| is) the .*value)\b/i,
  /\b(?:what|where)\s+did\s+you\s+(?:change|edit|modify|update)\b/i,
  /\b(?:do not|don't|dont|never)\s+(?:modify|change|edit|update)\b/i
] as const

function stripEditProhibitions(text: string): string {
  let result = text
  for (const pattern of NO_EDIT_PROHIBITION_PATTERNS) {
    const match = pattern.exec(result)
    if (match && match.index !== undefined) {
      result = result.slice(0, match.index) + " ".repeat(match[0].length) + result.slice(match.index + match[0].length)
    }
  }
  return result
}

function hasEditImperativeOutsideProhibition(text: string): boolean {
  const sanitized = stripEditProhibitions(text)
  return POSITIVE_EDIT_PATTERNS.some((editPattern) => editPattern.test(sanitized))
}

export function isDesignContinuationEdit(prompt: string): boolean {
  const text = typeof prompt === "string" ? prompt.trim() : ""
  if (!text) return false
  const continuation =
    /(?:按你(?:刚才|刚刚)?说的|按(?:刚才|刚刚)的?方案|就按方案\s*[一二三四五\d]+|按第\s*[一二三四五\d]+\s*个?方案|according to (?:your )?(?:previous )?suggestion|apply (?:option|方案)\s*[1-9])/i.test(
      text
    )
  const edit =
    /(?:改|调整|修改|编辑|实现|应用|采用|替换|更新|change|edit|apply|update|modify)/i.test(text)
  return continuation && edit
}

export function classifyDesignConversationIntent(prompt: string): DesignConversationIntent {
  const text = typeof prompt === "string" ? prompt.trim() : ""
  if (!text) return "ambiguous"
  if (isDesignContinuationEdit(text)) return "modify"
  const hasNoEditProhibition = NO_EDIT_PROHIBITION_PATTERNS.some((pattern) => pattern.test(text))
  if (hasNoEditProhibition)
    return hasEditImperativeOutsideProhibition(text) ? "modify" : "read_only"
  if (hasEditImperativeOutsideProhibition(text)) return "modify"
  if (READ_ONLY_PATTERNS.some((pattern) => pattern.test(text))) return "read_only"
  if (POSITIVE_EDIT_PATTERNS.some((pattern) => pattern.test(text))) return "modify"
  if (
    /[?？]/.test(text) &&
    /(?:什么|哪些|哪里|为什么|为何|多少|是否|怎么|what|why|where|which|how|how much)/i.test(text)
  )
    return "read_only"
  return "ambiguous"
}
