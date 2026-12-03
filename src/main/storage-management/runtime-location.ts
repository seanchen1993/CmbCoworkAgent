import { join } from "node:path"
import { equalStoragePaths, getStorageLocation, type StorageLocation } from "./location"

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

export function migratedMainTransaction(path: string): string | undefined {
  if (process.platform !== "win32") return undefined
  // Enrolling the default store can happen after this process cached its original root.
  const location = getStorageLocation()
  if (equalStoragePaths(path, join(location.root, "cmbcoworkagent.sqlite"))) {
    return (
      location.lastTransactionId ??
      (location.generation === 1 ? "initial-" + location.datasetId : undefined)
    )
  }
  return undefined
}

export function refreshWindowsStorageLocation(): StorageLocation {
  cached = undefined
  return windowsStorageLocation()
}
