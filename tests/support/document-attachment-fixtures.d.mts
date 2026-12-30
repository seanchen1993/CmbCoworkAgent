export function croppedWord(texts: string[], corrupt?: boolean, render?: boolean): Buffer
export function visualDocx(
  pngs: readonly (Buffer | null)[],
  options?: { imageOnly?: boolean, missingRelationship?: boolean }
): Buffer

export function mixedWordDrawings(first: Buffer, last: Buffer, mode?: "single" | "small" | "total"): Buffer
export function visualXlsx(png: Buffer): Buffer
export function mixedWorkbook(): Promise<Buffer>
export function visualPdf(count?: number, scan?: boolean): Buffer
export function visualPptx(png: Buffer, count?: number): Buffer

export function mixedSheetDrawings(
  png: Buffer, first: "emf" | "missing" | "external" | "missing-part" | "duplicate" | "broken"
): Buffer
