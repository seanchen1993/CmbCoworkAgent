const HARNESS_FEATURE_NAME_PATTERN = /^[\u4e00-\u9fffA-Za-z0-9_+-]+$/u
const HARNESS_FEATURE_NAME_DISALLOWED_CHARS_PATTERN = /[^\u4e00-\u9fffA-Za-z0-9_+-]+/gu

export function getHarnessFeatureNameError(name: string): string | null {
  return HARNESS_FEATURE_NAME_PATTERN.test(name)
    ? null
    : "特性名称仅支持中文、英文字母、数字、+、-、_，不允许空格"
}

export function sanitizeHarnessFeatureName(name: string): string {
  return name.replace(HARNESS_FEATURE_NAME_DISALLOWED_CHARS_PATTERN, "")
}
