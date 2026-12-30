// Raw input budget for one local file program, independent of model payload,
// archive expansion, generated files and preview limits.
export const FILE_PROGRAM_INPUT_MIB = 1024
export const FILE_PROGRAM_INPUT_BYTES = FILE_PROGRAM_INPUT_MIB * 1024 ** 2
export const FILE_OUTPUT_MIB = 64
export const FILE_OUTPUT_TOTAL_MIB = 256
export const FILE_OUTPUT_TOTAL_BYTES = FILE_OUTPUT_TOTAL_MIB * 1024 ** 2

// Only these small projections may be offered to the model. Request and
// provider budgets still apply after projection.
export const FILE_PREVIEW_MIB = 8
export const FILE_PREVIEW_TOTAL_BYTES = 64 * 1024 ** 2
export const FILE_REPORT_BYTES = 49152

export class FileInputLimitError extends Error {
  constructor(bytes: number) {
    super(
      `所选文件合计 ${bytes} 字节，超过文件编程每批 ${FILE_PROGRAM_INPUT_MIB} MiB 上限。请分批选择或缩小文件。未运行 Python。`
    )
  }
}

export function checkFileInputBytes(bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw Error("invalid_size")
  if (bytes > FILE_PROGRAM_INPUT_BYTES) throw new FileInputLimitError(bytes)
}
