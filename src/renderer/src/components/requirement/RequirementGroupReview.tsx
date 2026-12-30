import { useEffect, useImperativeHandle, useRef, useState, type Ref, type ReactNode } from "react"
import { toast } from "sonner"
import { Users } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { openCreateZhaohuGroup } from "@/lib/create-zhaohu-group"
import { useRequirementProductStore } from "@/lib/requirement-product-store"
import { getRequirementZhaohuGroup, migrateLegacyRequirementGroup, readLegacyRequirementGroup, requirementGroupReceipt, saveRequirementZhaohuGroup, type RequirementZhaohuGroup } from "@/lib/requirement-zhaohu-group"
import type { RequirementRecord } from "./requirement-data"

export type RequirementGroupReviewHandle = { canProceed: () => boolean }
export type RequirementGroupAction = { label: string; disabled: boolean; title?: string; onSelect: () => void }

// 产品模式拉群暂未开放，正式上线时改为 true。
export const REQUIREMENT_GROUP_ENABLED = false

type RequirementGroupReviewProps = {
  ref: Ref<RequirementGroupReviewHandle>
  requirement: RequirementRecord
  publish: boolean
  disabled?: boolean
  onContinue: () => void
  renderAction?: (action: RequirementGroupAction) => ReactNode
}

export function RequirementGroupHint({ children, side = "bottom" }: { children: ReactNode; side?: "bottom" | "left" }) {
  const [open, setOpen] = useState(false)
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverAnchor asChild>
      <div className={side === "bottom" ? "ml-auto shrink-0" : undefined}
        onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>{children}</div>
    </PopoverAnchor>
    <PopoverContent side={side} className="pointer-events-none w-auto text-xs"
      onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()}>
      正在火速开发，敬请期待
    </PopoverContent>
  </Popover>
}

export function RequirementGroupReview(props: RequirementGroupReviewProps) {
  if (REQUIREMENT_GROUP_ENABLED) return <EnabledRequirementGroupReview {...props} />
  const action: RequirementGroupAction = { label: "一键拉群", disabled: true, onSelect: () => {} }
  return props.renderAction ? props.renderAction(action) : <RequirementGroupHint>
    <Button type="button" size="sm" variant="link" className="h-7 gap-1 px-0" disabled><Users className="size-3.5" />{action.label}</Button>
  </RequirementGroupHint>
}

function EnabledRequirementGroupReview({ ref, requirement, publish, disabled, onContinue, renderAction }: RequirementGroupReviewProps) {
  const requirementId = requirement.id
  const saved = useRequirementProductStore(state => state.relations.requirements[requirementId]?.zhaohuGroup)
  const [legacyGroup] = useState(() => readLegacyRequirementGroup(requirementId))
  const [unsavedGroup, setUnsavedGroup] = useState<RequirementZhaohuGroup | null>(null)
  const group = saved ?? unsavedGroup ?? legacyGroup
  const [creating, setCreating] = useState(false)
  const creatingRef = useRef(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (legacyGroup) void migrateLegacyRequirementGroup(requirementId, legacyGroup).catch(() => {})
  }, [requirementId, legacyGroup])

  useImperativeHandle(ref, () => ({
    canProceed: () => {
      if (group || getRequirementZhaohuGroup(requirementId)) return true
      setOpen(true)
      return false
    }
  }), [group, requirementId])

  const createGroup = async (): Promise<void> => {
    if (creatingRef.current || group || getRequirementZhaohuGroup(requirementId)) return
    creatingRef.current = true
    setCreating(true)
    try {
      const result = await openCreateZhaohuGroup({
        source: { type: "product_mode", id: requirementId },
        groupName: `【需求】${requirement.title}`,
        defaultContextMode: "blank",
        openingMessage: `大家好，我是本群的需求协作助手 👋\n\n本群用于推进「${requirement.title}」。我可以协助澄清需求、整理待办、跟踪进度与阻塞。\n\n和我协作时，请记住两点：\n1. 回复我提出的问题：请在回复中 @CMBDevClaw Bot，并写明你的答案。只回复、不 @，我收不到这条信息。\n2. 向我提问或交办任务：也请先 @CMBDevClaw Bot，再写清需要我处理的事。未 @ 的普通群消息不会触发我处理。`
      })
      const receipt = requirementGroupReceipt(result)
      if (!receipt) return
      try {
        await saveRequirementZhaohuGroup(requirementId, receipt)
      } catch (error) {
        // Keep the receipt locally if storage fails, preventing another creation in this view.
        setUnsavedGroup(receipt)
        throw error
      }
    } catch (error) {
      toast.error(`群聊关联未完成，请勿重复建群：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      creatingRef.current = false
      setCreating(false)
    }
  }

  const action: RequirementGroupAction = {
    label: group?.status === "pending" ? "已建群，待接入" : group ? "已拉群" : "一键拉群",
    disabled: !!group || creating,
    title: group?.status === "pending" ? "请在招乎完成 Bot 接入，无需重新建群" : undefined,
    onSelect: () => void createGroup()
  }

  return <>
    {renderAction ? renderAction(action) : <Button type="button" size="sm" variant="link" className="ml-auto h-7 shrink-0 gap-1 px-0"
      disabled={action.disabled} title={action.title} onClick={action.onSelect}><Users className="size-3.5" />{action.label}</Button>}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>建议先拉群讨论需求</DialogTitle>
          <DialogDescription className="pt-2 leading-6">
            当前需求尚未关联协作群。建议邀请业务、UI 设计、开发等相关同事共同讨论{publish ? "PRD 文档" : "需求草稿"}，由 Bot 协助收集反馈、协调分歧，达成一致后再{publish ? "发布到需求空间 3.0" : "生成 PRD"}，减少后续返工。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={disabled} onClick={() => { setOpen(false); onContinue() }}>
            {publish ? "不，继续发布" : "不，继续生成PRD"}
          </Button>
          <Button disabled={action.disabled} onClick={() => { setOpen(false); action.onSelect() }}>好的，确认拉群</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
