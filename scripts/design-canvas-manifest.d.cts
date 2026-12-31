interface CanvasManifestEntry {
  path: string
  size: number
  sha256: string
}

declare const manifest: {
  readVerifiedCanvasAsset(root: string, entry: CanvasManifestEntry): Buffer
  verifyDesignCanvasResources(resourcesDir: string): Map<string, CanvasManifestEntry>
}

export = manifest
