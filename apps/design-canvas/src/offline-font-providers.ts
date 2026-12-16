// OpenPencil imports Unifont statically. Its Node entry also imports filesystem
// helpers, which cannot run in this renderer. Keep disabled providers fail-closed.
function offlineOnly(): never {
  throw new Error("Online font providers are unavailable in Design Canvas")
}

export const createUnifont = offlineOnly
export const providers = {
  google: offlineOnly,
  googleicons: offlineOnly,
  fontsource: offlineOnly,
  bunny: offlineOnly,
  fontshare: offlineOnly
}
