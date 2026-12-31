export function NewRequirementChatWelcome({
  userName,
  centeredComposer = false
}: {
  userName?: string
  centeredComposer?: boolean
}): React.JSX.Element {
  const name = userName?.trim()
  return (
    <div
      className={`pointer-events-none text-center px-4 ${centeredComposer ? "mb-10" : "absolute inset-x-0 z-10 top-1/3"}`}
    >
      <h1 className="flex items-center justify-center gap-1 whitespace-nowrap text-[clamp(1rem,2.2vw,1.875rem)] font-semibold text-foreground">
        <span className="min-w-0 truncate">{name ? <>你好，<span className="text-primary">{name}</span>！</> : "你好！"}</span>
        <span className="shrink-0">一句话开启新需求</span>
      </h1>
    </div>
  )
}
