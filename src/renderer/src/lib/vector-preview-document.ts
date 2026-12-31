function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function replaceAssetPaths(input: string, paths: Map<string, string>): string {
  let output = input
  for (const [path, url] of paths) {
    const variants = [path, `./${path}`, `/${path}`]
    for (const variant of variants) output = output.replace(new RegExp(escapeRegExp(variant), "g"), url)
  }
  return output
}

export const VECTOR_PREVIEW_IFRAME_SANDBOX = "allow-scripts" as const

export function buildVectorPreviewCsp(nonce: string): string {
  return `default-src 'none'; img-src blob: data:; font-src blob: data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none';`
}
