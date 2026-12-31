interface MachOSlice {
  arch: string
  minOS: string | null
  dylibs: string[]
  rpaths: string[]
}

interface MacPlistMinimum {
  key: string
  version: string
}

declare const compatibility: {
  readMachOSlices(filePath: string): MachOSlice[]
  readInfoPlist(plistPath: string): Record<string, unknown>
  getPlistMinimums(info: Record<string, unknown>, arch: string): MacPlistMinimum[]
  compareMacVersions(left: string, right: string): number
}

export = compatibility
