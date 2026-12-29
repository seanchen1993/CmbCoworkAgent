import type { ReactNode, RefObject } from "react"
import {
  ArrowLeft, Brain, ChevronDown, ChevronUp, Circle, Folder, ListChecks, MessageCircle, Plus, Search, Settings2
} from "lucide-react"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import { BotAvatar } from "./BotAvatar"
import { useBotViewStore } from "./view-store"

const payment = "text-blue-700 dark:text-blue-300"
const orders = "text-violet-700 dark:text-violet-300"
const paymentTint = "bg-blue-50 dark:bg-blue-500/15"
const ordersTint = "bg-violet-50 dark:bg-violet-500/15"
const muted = "text-neutral-600 dark:text-neutral-400"
const inset = "rounded-xl bg-neutral-100 dark:bg-white/5"

function GuidePanel({ number, title, caption, children }: {
  number: string
  title: string
  caption: string
  children: ReactNode
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-neutral-200 p-3.5 dark:border-white/15">
      <h3 className="flex items-center gap-2 text-base font-semibold">
        <span className="text-neutral-500 dark:text-neutral-400">{number}</span>{title}
      </h3>
      <div className="flex flex-1 flex-col justify-center gap-2.5">{children}</div>
      <p className={cn("text-xs leading-relaxed", muted)}>{caption}</p>
    </section>
  )
}

// These are visual examples, not interactive controls.
function ExampleSwitcher({ bots = false }: { bots?: boolean }) {
  const active = "rounded-md bg-white font-medium text-neutral-900 shadow-sm dark:bg-neutral-600 dark:text-white"
  return (
    <div className={cn("flex items-center gap-2 text-xs", muted)}>
      {bots && <ArrowLeft size={14} />}
      <div className="inline-flex rounded-lg bg-black/5 p-0.5 dark:bg-white/10">
        <span className={cn("px-1.5 py-1", !bots && active)}>任务视图</span>
        <span className={cn("px-2 py-1", bots && active)}>Bots</span>
      </div>
      <Settings2 size={14} />
      {bots && <><Search size={14} /><Plus size={15} /></>}
    </div>
  )
}

function ExampleBot() {
  return <><BotAvatar color="#a56a36" shape="hexagon" size={20} animated={false} />小智</>
}

function Conversations() {
  return (
    <div className="relative isolate grid grid-cols-[minmax(0,1fr)_minmax(5.5rem,36%)] items-center gap-y-1.5 py-2 pl-2">
      <div aria-hidden="true" className={cn("absolute inset-y-0 left-0 -z-10 w-[64%]", inset)} />
      <ExampleSwitcher bots />
      <div className={cn("col-start-1 flex items-center gap-1 text-xs", muted)}>
        <ChevronDown size={14} />关联项目 2
      </div>
      <span className="flex items-center gap-2 pl-5 font-medium"><Folder className={payment} size={17} />支付项目</span>
      <div className={cn("flex items-center gap-1", payment)}>
        <ArrowLeft size={14} /><span className={cn("rounded-md px-2 py-0.5 font-medium", paymentTint)}>项目对话</span>
      </div>
      <span className="flex items-center gap-2 pl-5 font-medium"><Folder className={orders} size={17} />订单项目</span>
      <span className="col-start-1 mr-2 flex items-center gap-2 rounded-lg bg-black/5 px-2 py-1.5 font-medium dark:bg-white/10">
        <ExampleBot />
      </span>
      <div className="flex items-center gap-1">
        <ArrowLeft size={14} /><span className={cn("rounded-md px-2 py-0.5 font-medium", inset)}>独立对话</span>
      </div>
    </div>
  )
}

function Tasks() {
  const rows = [
    { label: "非项目任务", Icon: ListChecks, tasks: ["整理周报"], tint: inset, color: muted },
    { label: "支付项目", Icon: Folder, tasks: ["接口联调", "ST 测试"], tint: paymentTint, color: payment },
    { label: "订单项目", Icon: Folder, tasks: ["回归测试", "服务上线"], tint: ordersTint, color: orders }
  ]
  return (
    <div className="relative isolate grid grid-cols-[minmax(9.5rem,43%)_1fr] items-center gap-y-1 py-2 text-xs">
      <div aria-hidden="true" className={cn("absolute inset-y-0 left-0 -z-10 w-[max(9.5rem,43%)]", inset)} />
      <div className="pl-2"><ExampleSwitcher /></div>
      <div className="col-start-1 flex items-center gap-1.5 px-2 py-1">
        <Circle className={muted} size={14} />全部任务 5
      </div>
      {rows.map(({ label, Icon, tasks, tint, color }) => (
        <div className="col-span-2 grid grid-cols-subgrid items-center" key={label}>
          <span className="flex items-center gap-1.5 px-2">
            <Icon className={color} size={14} />{label} {tasks.length}
          </span>
          <div className="flex items-center">
            <span className="h-px w-3 shrink-0 bg-neutral-300 dark:bg-neutral-600" />
            <div className={cn("flex flex-1 flex-wrap gap-x-3 gap-y-1 rounded-md px-2 py-1.5", tint)}>
              {tasks.map(task => (
                <span key={task} className="flex items-center gap-1 whitespace-nowrap"><Circle size={11} />{task}</span>
              ))}
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

function Memory() {
  return (
    <>
      <div className={cn("flex items-center justify-center gap-2 py-3", inset)}>
        <Brain size={18} /> <strong className="font-semibold">Bot 共享</strong>
        <span className={cn("border-l border-neutral-400/50 pl-2", muted)}>所有对话可用</span>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {[
          { label: "独立对话", Icon: MessageCircle, tint: inset, color: "", scope: "仅私聊" },
          { label: "支付项目", Icon: Folder, tint: paymentTint, color: payment, scope: "项目内" },
          { label: "订单项目", Icon: Folder, tint: ordersTint, color: orders, scope: "项目内" }
        ].map(({ label, Icon, tint, color, scope }) => (
          <div key={label} className={cn("rounded-lg py-2.5 text-center", tint)}>
            <div className={cn("mb-1 flex items-center justify-center gap-1 font-medium", color)}>
              <Icon size={15} />{label}
            </div>
            <span className={muted}>{scope}</span>
          </div>
        ))}
      </div>
    </>
  )
}

function Channels() {
  const dot = "size-2 rounded-full bg-green-600 dark:bg-green-400"
  const action = "rounded-md border border-neutral-200 px-2 py-1 dark:border-white/15"
  return (
    <div className="relative grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1 text-xs">
      <div className="col-span-2 flex flex-wrap items-center justify-between gap-1">
        <span className="flex items-center gap-1 font-medium"><Folder size={16} className={payment} />支付项目</span>
        <span className={cn("flex items-center gap-1 px-2 py-1", inset)}>
          任务 2 <span className="mx-1 h-3 border-l border-neutral-400/50" /><ExampleBot />
        </span>
        <span className="flex items-center gap-1.5 rounded-lg border border-green-600 bg-green-500/10 px-2 py-1 font-medium">
          <span className={dot} />群聊<span className={dot} />私聊<ChevronUp size={13} />
        </span>
      </div>
      <div className="w-24 self-start pt-3 text-green-700 dark:text-green-400">
        点右上角
        <svg className="absolute top-5 left-14 h-8 w-[calc(100%-11rem)]" viewBox="0 0 180 32" preserveAspectRatio="none"
          aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M1 31 C36 -2 146 28 178 2 M169 2 L178 2 175 10" />
        </svg>
      </div>
      <div className="grid grid-cols-[1fr_auto] items-center gap-y-1.5 rounded-xl border border-neutral-200 px-3 py-2 shadow-sm dark:border-white/15">
        <strong className="col-span-2 font-semibold">招乎接入</strong>
        <div>项目专属招乎群<div className={muted}>支付协作群 · 在线</div></div>
        <div className="flex gap-1"><span className={action}>换绑</span><span className={action}>解绑</span></div>
        <div>本人私聊<div className={muted}>已接入 · 在线</div></div>
        <span className={cn(action, "justify-self-end")}>解绑</span>
      </div>
    </div>
  )
}

export function BotProjectGuide({ open, onClose, returnFocus }: {
  open: boolean
  onClose(): void
  returnFocus: RefObject<HTMLButtonElement | null>
}) {
  return (
    <Dialog open={open} onOpenChange={next => {
      if (next) return
      onClose()
      if (!useBotViewStore.getState().projectGuideSeen) useBotViewStore.setState({ projectGuideSeen: true })
    }}>
      <DialogContent
        data-bot-popup
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-[920px] flex-col gap-3 rounded-2xl border-neutral-200 bg-white p-5 text-neutral-900 sm:rounded-2xl dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
        onCloseAutoFocus={event => {
          event.preventDefault()
          returnFocus.current?.focus({ preventScroll: true })
        }}
      >
        <div className="pr-6">
          <DialogTitle className="text-xl">了解 Bot 与项目</DialogTitle>
          <DialogDescription className={cn("mt-1 text-[13px]", muted)}>
            同一个 Bot 可以负责多个项目。身份和职责共享，对话上下文、任务、工作区相互独立。
          </DialogDescription>
        </div>
        <div className="grid min-h-0 gap-3 overflow-y-auto text-[13px] min-[820px]:grid-cols-2">
          <GuidePanel number="01" title="对话与上下文" caption="展开「关联项目」选项目，或直接点「小智」单独聊。">
            <Conversations />
          </GuidePanel>
          <GuidePanel number="02" title="任务与工作区" caption="各项目的任务和工作区相互独立，且与 Bot 的独立对话隔离。">
            <Tasks />
          </GuidePanel>
          <GuidePanel number="03" title="记忆范围" caption="项目内记忆仅用于当前项目及其任务。">
            <Memory />
          </GuidePanel>
          <GuidePanel number="04" title="招乎接入" caption="招乎私聊只能绑定一个 Bot 会话，可选独立会话、支付项目或订单项目。">
            <Channels />
          </GuidePanel>
        </div>
        <DialogClose className="self-end rounded-lg bg-neutral-900 px-5 py-2 text-sm font-medium text-white hover:bg-neutral-700 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300">
          我知道了
        </DialogClose>
      </DialogContent>
    </Dialog>
  )
}
