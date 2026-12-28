import { MAX_BUSINESS_ROLES, validBusinessRole } from "../../shared/bots/im-mentions"
import { z } from "zod"
import { BotError } from "../../shared/bots/contracts"
import { botIdentifier } from "../../shared/bots/validation"
import { botImExternalId, type BotGroupContextSelection } from "../../shared/bots/im-channel"
import {
  GROUP_OPEN_ID,
  MAX_GROUP_INVITEES,
  MAX_GROUP_OPENING,
  type CreateZhaohuGroupInput
} from "../../shared/bots/im-create-group"

export function parseImGroupSelection(raw: unknown) {
  let choice: BotGroupContextSelection | undefined
  if (raw !== undefined) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new BotError("INVALID_INPUT", "群上下文选择无效")
    const selection = raw as Record<string, unknown>
    if (selection.includeWorkspaceFiles !== undefined && selection.includeWorkspaceFiles !== true)
      throw new BotError("INVALID_INPUT", "工作空间文件选项无效")
    const workspace =
      selection.includeWorkspaceFiles === true ? { includeWorkspaceFiles: true as const } : {}
    if (
      selection.mode === "independent" &&
      Object.keys(selection).every((k) => ["mode", "includeWorkspaceFiles"].includes(k))
    )
      choice = { mode: "independent", ...workspace }
    else if (
      (selection.mode === "copy_private_history" || selection.mode === "copy_tasks") &&
      Object.keys(selection).every((k) =>
        [
          "mode",
          "workIds",
          "includeTaskWorkspaces",
          "useOriginalTaskWorkspaces",
          "includeWorkspaceFiles"
        ].includes(k)
      ) &&
      Array.isArray(selection.workIds)
    ) {
      const workIds: string[] = selection.workIds.map((id: unknown) => botIdentifier(id))
      if (new Set(workIds).size !== workIds.length)
        throw new BotError("INVALID_INPUT", "任务选择重复")
      if (
        selection.includeTaskWorkspaces !== undefined &&
        (selection.includeTaskWorkspaces !== true || !workIds.length)
      )
        throw new BotError("INVALID_INPUT", "任务工作目录选项无效")
      if (
        selection.useOriginalTaskWorkspaces !== undefined &&
        (selection.useOriginalTaskWorkspaces !== true ||
          !workIds.length ||
          selection.includeTaskWorkspaces)
      )
        throw new BotError("INVALID_INPUT", "任务工作目录选项无效")
      if (
        selection.mode === "copy_tasks" &&
        !selection.includeTaskWorkspaces &&
        !selection.useOriginalTaskWorkspaces
      )
        throw new BotError("INVALID_INPUT", "请选择要带入的任务及其工作目录")
      choice = {
        mode: selection.mode,
        workIds,
        ...(selection.includeTaskWorkspaces ? { includeTaskWorkspaces: true as const } : {}),
        ...(selection.useOriginalTaskWorkspaces
          ? { useOriginalTaskWorkspaces: true as const }
          : {}),
        ...workspace
      }
    } else if (selection.mode === "connect_current" && Object.keys(selection).length === 1)
      choice = { mode: "connect_current" }
    else if (
      selection.mode === "space_connect" &&
      Object.keys(selection).every((key) =>
        ["mode", "spaceId", "projectId", "replaceBindingId"].includes(key)
      )
    )
      choice = {
        mode: "space_connect",
        spaceId: botIdentifier(selection.spaceId),
        projectId: botIdentifier(selection.projectId),
        ...(selection.replaceBindingId === undefined
          ? {}
          : { replaceBindingId: botImExternalId(selection.replaceBindingId) })
      }
    else if (selection.mode === "reconnect" && Object.keys(selection).length === 2)
      choice = {
        mode: selection.mode,
        previousBindingId: botImExternalId(selection.previousBindingId)
      }
    else throw new BotError("INVALID_INPUT", "群上下文选择无效")
  }
  return choice
}

const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    (text) =>
      !Array.from(text).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
const body = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((text) => !text.includes("\0"))
const groupRequest = z
  .object({
    expectedScope: z.string().min(1).max(128),
    expectedProjectThreadId: z.string().optional(),
    directoryScope: z.string().regex(/^im-[a-f0-9]{64}$/).optional(),
    operationId: z.string(),
    botId: z.string(),
    groupName: label,
    members: z
      .array(z.object({
        openId: z.string().trim().regex(GROUP_OPEN_ID),
        name: label,
        businessRoles: z.array(z.string().refine(validBusinessRole).transform(role => role.trim()))
          .max(MAX_BUSINESS_ROLES).transform(roles => [...new Set(roles)]).optional()
      }).strict())
      .max(MAX_GROUP_INVITEES),
    selection: z.unknown(),
    openingMessage: body(MAX_GROUP_OPENING).optional(),
    businessContext: z
      .object({
        title: body(200),
        description: body(8000).optional(),
        links: z
          .array(
            z
              .string()
              .trim()
              .max(2048)
              .refine((value) => {
                if (!URL.canParse(value)) return false
                const url = new URL(value)
                return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
              })
          )
          .max(20)
          .optional()
      })
      .strict()
      .optional()
  })
  .strict()

export function parseCreateZhaohuGroup(raw: unknown): CreateZhaohuGroupInput {
  const parsed = groupRequest.safeParse(raw)
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path[0]
    const message =
      path === "members"
        ? "请检查群成员的姓名、招乎 OpenID 和业务角色。"
        : path === "businessContext"
          ? "请检查业务背景内容和链接。"
          : path === "openingMessage"
            ? "请检查开场白内容和长度。"
            : "请检查招乎建群信息。"
    throw new BotError("INVALID_INPUT", message)
  }
  const { data } = parsed
  if (new Set(data.members.map((member) => member.openId)).size !== data.members.length)
    throw new BotError("INVALID_INPUT", "群成员不能重复。")
  const selection = parseImGroupSelection(data.selection)
  if (!selection || selection.mode === "reconnect" || selection.mode === "reuse_bot_thread")
    throw new BotError("INVALID_INPUT", "请选择新群的上下文。")
  if (selection.mode === "space_connect") {
    if (data.businessContext) throw new BotError("INVALID_INPUT", "项目群使用当前项目会话，不能另外带入业务背景。")
    data.expectedProjectThreadId = botIdentifier(data.expectedProjectThreadId)
  } else if (data.expectedProjectThreadId !== undefined) {
    throw new BotError("INVALID_INPUT", "建群方式与项目会话不匹配。")
  }
  return {
    ...data,
    botId: botIdentifier(data.botId),
    operationId: botIdentifier(data.operationId),
    selection
  }
}
