import { z } from "zod"
import { CODEGEN_LIMITS, CodegenError } from "./design-codegen"

const id = z.string().min(1).max(256)
const name = z.string().min(1).max(512)
const path = z.string().min(1).max(1024)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const size = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const framework = z.enum(["react", "vue", "html"])
const styling = z.enum(["css", "tailwind"])

export function validateCodegen<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) {
    const issue = result.error.issues[0]
    throw new CodegenError(
      "INVALID_INPUT",
      `Invalid codegen input at ${issue.path.join(".") || "root"}: ${issue.message}`
    )
  }
  return result.data
}

const content = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("asset"), assetId: id })
])
const diagnostic = z.strictObject({
  code: id,
  severity: z.enum(["info", "warning", "error"]),
  message: z.string().max(8192),
  nodeId: id.optional(),
  path: path.optional()
})

export function checkCodegenLimit(size: number, max: number, label: string) {
  if (size > max)
    throw new CodegenError("LIMIT_EXCEEDED", `${label} exceeds the V1 limit of ${max}`)
}

export const codegenSourceSchema = z.object({
  sessionId: id,
  revision: size,
  pageId: id,
  nodeIds: z.array(id).min(1).max(CODEGEN_LIMITS.pageMax),
  snapshotSha256: sha256
})
const responseDiagnostic = diagnostic.loose()
export const codegenAssetRefSchema = z.object({
  assetId: id,
  mimeType: name,
  byteLength: size,
  sha256,
  suggestedPath: path.optional()
})
export const codegenSummarySchema = z.object({
  source: codegenSourceSchema,
  pageName: z.string().max(4096),
  designSystemId: id.optional(),
  referenceAssetId: id.optional(),
  diagnostics: z.array(responseDiagnostic)
})
export const codegenDesignNodeSchema = z.object({
  id,
  parentId: id.optional(),
  childIds: z.array(id),
  type: name,
  name: z.string().max(4096),
  visible: z.boolean(),
  bounds: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite(),
    height: z.number().finite()
  }),
  layout: z
    .object({
      kind: z.enum(["absolute", "horizontal", "vertical", "grid"]),
      spacing: z.number().finite().optional(),
      padding: z
        .object({
          top: z.number().finite(),
          right: z.number().finite(),
          bottom: z.number().finite(),
          left: z.number().finite()
        })
        .optional(),
      horizontalSizing: z.enum(["fixed", "hug", "fill"]).optional(),
      verticalSizing: z.enum(["fixed", "hug", "fill"]).optional(),
      horizontalConstraint: z.enum(["start", "end", "center", "stretch", "scale"]).optional(),
      verticalConstraint: z.enum(["start", "end", "center", "stretch", "scale"]).optional()
    })
    .optional(),
  text: z.string().optional(),
  css: z.record(z.string(), z.string()).optional(),
  component: z
    .object({
      id,
      key: id.optional(),
      variants: z.record(z.string(), z.string()).optional()
    })
    .optional(),
  tokenBindings: z.record(z.string(), z.string()).optional(),
  assetIds: z.array(id).optional()
})
export const codegenDesignComponentSchema = z.object({
  id,
  key: id.optional(),
  name: z.string().max(4096),
  variantValues: z.record(z.string(), z.array(z.string())),
  slots: z.array(z.string()),
  instanceNodeIds: z.array(id),
  propCandidates: z
    .array(
      z.object({
        name: z.string(),
        type: z.enum(["text", "boolean", "variant", "slot"])
      })
    )
    .optional()
})
export const codegenDesignTokenSchema = z.object({
  key: id,
  name: z.string(),
  collection: z.string(),
  defaultMode: id,
  cssName: z.string().optional(),
  type: z.enum(["color", "number", "string", "boolean"]),
  valuesByMode: z.record(
    z.string(),
    z.union([z.string(), z.number().finite(), z.boolean(), z.null(), z.object({ alias: id })])
  )
})
export const codegenBaselineSchema = z.object({
  source: codegenSourceSchema,
  framework,
  styling,
  entryPaths: z.array(path).min(1),
  files: z.array(
    z.object({
      path,
      content,
      rootNodeIds: z.array(id).optional(),
      elementNodeIds: z.array(id.nullable()).optional()
    })
  ),
  assets: z.array(codegenAssetRefSchema),
  dependencies: z.array(
    z.object({ name, versionRange: name.optional(), kind: z.enum(["runtime", "build"]) })
  ),
  diagnostics: z.array(responseDiagnostic)
})
