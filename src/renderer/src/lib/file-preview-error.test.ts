import { describe, expect, it } from "vitest"
import { WORKSPACE_FILE_PREVIEW_ERROR_CODES } from "../../../shared/workspace-file-preview"
import { formatFilePreviewError, normalizeFilePreviewError } from "./file-preview-error"

describe("file preview error presentation", () => {
  it("does not describe an application path boundary as a Windows permission failure", () => {
    const friendly = formatFilePreviewError({
      message: "Access denied: path outside workspace",
      code: WORKSPACE_FILE_PREVIEW_ERROR_CODES.SOURCE_OUTSIDE_TRUSTED_ROOT
    })
    expect(friendly.title).toBe("文件不在允许的访问范围")
    expect(friendly.description).not.toContain("操作系统")
  })

  it.each([
    "Office 文件超过 50 MiB 预览上限，请保存原文件查看。",
    "Office 附件解压总量超过 64MB 上限",
    "Office 预览内容超过上限，请保存原文件查看",
    "工作表超过 50 列，请保存原文件查看",
    "文档内容过多，请保存原文件查看"
  ])("shows the exact Office preview limit for %s", (message) => {
    const friendly = formatFilePreviewError({
      message,
      code: WORKSPACE_FILE_PREVIEW_ERROR_CODES.UNKNOWN
    })
    expect(friendly.title).toBe("文档超出预览范围")
    expect(friendly.description).toBe(message)
  })

  it("explains a broken Office archive without showing internal details", () => {
    const friendly = formatFilePreviewError({ message: "Office 附件不是有效的 ZIP 文档" })
    expect(friendly.title).toBe("无法预览该文档")
    expect(friendly.description).toContain("扩展名")
  })

  it("keeps real EACCES errors actionable", () => {
    const friendly = formatFilePreviewError({
      message: "EACCES: permission denied, open 'C:\\private\\report.txt'",
      code: WORKSPACE_FILE_PREVIEW_ERROR_CODES.FILESYSTEM_PERMISSION_DENIED
    })
    expect(friendly.title).toBe("系统拒绝读取文件")
    expect(friendly.detail).toContain("Windows 文件权限")
  })

  it("classifies legacy unstructured authorization errors without weakening the boundary", () => {
    const normalized = normalizeFilePreviewError(
      new Error("Access denied: external file preview has no trusted source grant")
    )
    expect(normalized.code).toBe(WORKSPACE_FILE_PREVIEW_ERROR_CODES.SOURCE_AUTHORIZATION_MISSING)
    expect(formatFilePreviewError(normalized).title).toBe("文件预览需要授权")
  })
})
