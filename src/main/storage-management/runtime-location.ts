import { getStorageLocation, type StorageLocation } from "./location"

let cached:
  | {
      override?: string
      profile?: string
      userProfile?: string
      location: StorageLocation
    }
  | undefined

/** Each desktop process owns one root for its lifetime. A migration starts a fresh process. */
export function windowsStorageLocation(): StorageLocation {
  const override = process.env.CMB_COWORK_AGENT_HOME
  const profile = process.env.LOCALAPPDATA
  const userProfile = process.env.USERPROFILE
  if (
    !cached ||
    cached.override !== override ||
    cached.profile !== profile ||
    cached.userProfile !== userProfile
  ) {
    cached = { override, profile, userProfile, location: getStorageLocation() }
  }
  return cached.location
}

export function mayUseLegacyDataRoot(): boolean {
  return process.platform !== "win32" || windowsStorageLocation().allowLegacyHomeReads
}
