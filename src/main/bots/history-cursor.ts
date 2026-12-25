import { createHash } from "node:crypto"
import { BotError } from "../../shared/bots/contracts"

export const historyScope = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export function decodeCursor(cursor: string | undefined, scope: string): [number, string] | undefined {
  if (cursor === undefined) return undefined
  try {
    if (typeof cursor !== "string" || cursor.length > 2048) throw 0
    const [saved, ordinal, id] = JSON.parse(Buffer.from(cursor, "base64url").toString())
    if (saved !== scope || !Number.isSafeInteger(ordinal) || ordinal < 0 ||
        typeof id !== "string" || !id || id.length > 512) throw 0
    return [ordinal, id]
  } catch { throw new BotError("INVALID_INPUT", "历史分页已失效，请重新查询。") }
}
export function encodeCursor(scope: string, ordinal: number | null, id: string | null, more: boolean) {
  return more && ordinal !== null && id
    ? Buffer.from(JSON.stringify([scope, ordinal, id])).toString("base64url") : null
}
