import type AdmZip from "adm-zip"
import { presentationImageNotice } from "../shared/file-attachment"
import { type PagedDocument, UnreadableDocument } from "./paged-document"
import { imageType, type PresentationVisitor, visitPresentation } from "./presentation-parts"

function invalid(): never {
  throw new UnreadableDocument("PPTX 部件无效")
}

function matchingImageType(data: Buffer, mime: string) {
  const signature = data.toString("latin1", 0, 12)
  if (mime === "image/png") return signature.startsWith("\x89PNG\r\n\x1a\n")
  if (mime === "image/jpeg") return signature.startsWith("\xff\xd8\xff")
  return /^RIFF....WEBP$/s.test(signature)
}

export async function parsePptx(
  zip: AdmZip,
  out: PagedDocument,
  verifiedRead?: Parameters<typeof visitPresentation>[2],
  boundaries?: Pick<PresentationVisitor, "countPages" | "skippedPage">
) {
  await visitPresentation(
    zip,
    {
      ...boundaries,
      check: () => out.check(),
      verifyDrawings: out.images.deferredPreview,
      page: (index) => out.page(index, "张幻灯片"),
      text: (value) => out.append(value, true),
      breakLine: () => out.append("\n"),
      close(name) {
        if (name === "p") out.append("\n")
      },
      chart: () => out.images.omit("幻灯片图表仅支持提取部分文字"),
      async image(target, parts) {
        // Count actual internal parts, independently of decoder support. Never
        // inflate a media entry just to determine structure or deduplication.
        const file =
          target && (!out.images.deferredPreview || parts.hasPart(target)) ? target : undefined
        const mime = file && imageType(file)
        if (!file || !mime) {
          if (!out.images.deferredPreview) out.images.omit("幻灯片图片格式或链接不支持")
          else {
            const reason = file
              ? "幻灯片图片格式不支持"
              : target
                ? "幻灯片图片文件缺失或为空"
                : "幻灯片图片关系缺失或为外部链接"
            out.images.omit(reason)
            await out.figure("image/unsupported", async () => invalid(), file, reason)
          }
          return
        }
        let failure: unknown
        await out.figure(
          mime,
          async () => {
            try {
              const data = parts.read(file)
              if (!matchingImageType(data, mime)) invalid()
              return data
            } catch (error) {
              // A broken image may be omitted. Never swallow a document-wide resource limit.
              if (!(error instanceof UnreadableDocument)) failure = error
              throw error
            }
          },
          file
        )
        if (failure) throw failure
      }
    },
    verifiedRead
  )
  if (out.images.count) out.notices.add(presentationImageNotice)
}
