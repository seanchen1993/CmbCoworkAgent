import type { StorageLocation } from "./location"

export function activeMainProof(location: StorageLocation): string | undefined {
  return (
    location.lastTransactionId ??
    (location.generation === 1 && location.initialMainEnrolled
      ? "initial-" + location.datasetId
      : undefined)
  )
}
