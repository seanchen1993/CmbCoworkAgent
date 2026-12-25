// Raw input budget for one local file program, independent of model payload,
// archive expansion, generated files and preview limits.
export const FILE_PROGRAM_INPUT_MIB = 512
export const FILE_PROGRAM_INPUT_BYTES = FILE_PROGRAM_INPUT_MIB * 1024 ** 2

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
