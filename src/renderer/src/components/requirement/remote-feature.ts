export type RemoteResetTarget = "requirement" | "design" | "development"

export type RemoteFeature = {
  subjSrlId: string
  featureId: string
  featureNm: string
  sysNm?: string
  reqDocUrl?: string | null
  versionMonth?: string | null
  flwPsnId?: string | null
  flwPsnNm?: string | null
  busPerId?: string | null
  busPerNm?: string | null
  pmId?: string | null
  pmNm?: string | null
  baId?: string | null
  baNm?: string | null
  tmId?: string | null
  tmNm?: string | null
  testerId?: string | null
  testNm?: string | null
}

export function remoteFeatureRelationId(feature: RemoteFeature): string {
  return `remote:${feature.featureId}`
}

