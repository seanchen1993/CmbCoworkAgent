export function buildRequirementDevelopmentPrompt(input: {
  title: string
  requirementFilePath: string
  prototypeFilePaths: string[]
}): string {
  const formatPath = (path: string): string => `\`${path.replace(/\\/g, "/")}\``
  const prototypeLines = input.prototypeFilePaths.length
    ? input.prototypeFilePaths.map((path) => `  - ${formatPath(path)}`).join("\n")
    : "  无"
  return `
需求名称：${input.title}
需求文件：${formatPath(input.requirementFilePath)}
原型设计文件：${prototypeLines}

`
}
