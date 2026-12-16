export function countTextLines(value: string): number {
  if (!value.trim()) return 0
  let count = 1
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) count += 1
  }
  return count
}

export function hasRecordedFileUpload(value: string): boolean {
  return value.includes("setInputFiles")
}
