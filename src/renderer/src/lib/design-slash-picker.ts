export type DesignSlashMode = "none" | "html" | "vector"

export function getDesignSlashMode(
  input: string,
  isVectorCanvas: boolean,
  outputMode: "html" | "vector" | undefined
): DesignSlashMode {
  if (!/^\/(\S*)$/.test(input)) return "none"
  if (/^\/goal(?:\s|$)/i.test(input)) return "none"
  return isVectorCanvas || outputMode === "vector" ? "vector" : "html"
}
