export function visualDocx(
  pngs: readonly (Buffer | null)[],
  options?: { imageOnly?: boolean, missingRelationship?: boolean }
): Buffer

export function visualXlsx(png: Buffer): Buffer
export function visualPdf(count?: number, scan?: boolean): Buffer
export function visualPptx(png: Buffer, count?: number): Buffer
