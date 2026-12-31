import type { CSSProperties, ReactNode } from "react"
import { Button, type ButtonProps } from "@/components/ui/button"
import { cn } from "@/lib/utils"

// Visual motion adapted from InteractiveHoverButton (fancy-ui, RamaHerbin, MIT).
export default function InteractiveHoverButton({
  children,
  endIcon,
  className,
  ...props
}: Omit<ButtonProps, "asChild" | "variant"> & { endIcon?: ReactNode }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="lg"
      {...props}
      style={{
        ...props.style,
        "--animated-gradient-start": "oklch(from var(--primary) min(0.98, calc(l + 0.025)) min(0.32, calc(c * 1.45)) h)",
        "--animated-gradient-end": "oklch(from var(--primary) min(0.98, calc(l + 0.045)) min(0.32, calc(c * 1.7)) h)"
      } as CSSProperties}
      className={cn(
        "group relative isolate overflow-hidden rounded-full border border-foreground/25 bg-background-elevated px-4 text-sm font-medium text-foreground transition-[border-color,scale] duration-200 motion-safe:active:scale-[0.97] hover:border-[color:var(--animated-gradient-start)] active:border-[color:var(--animated-gradient-start)] hover:bg-background-elevated focus-visible:border-[color:var(--animated-gradient-start)] motion-reduce:transition-none",
        className
      )}
    >
      <span
        aria-hidden="true"
        data-hover-fill
        style={{ backgroundImage: "linear-gradient(to right, var(--animated-gradient-start), var(--animated-gradient-end))" }}
        className="pointer-events-none absolute inset-0 z-0 rounded-full bg-primary [clip-path:circle(4px_at_19px_50%)] group-hover:[clip-path:circle(150%_at_19px_50%)] group-focus-visible:[clip-path:circle(150%_at_19px_50%)] transition-[clip-path] duration-[600ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
      />
      <span data-hover-rest className="relative z-10 flex items-center gap-2 transition-[opacity,translate,filter] duration-500 ease-out group-hover:-translate-y-[70%] group-hover:opacity-0 group-hover:blur-[4px] group-focus-visible:-translate-y-[70%] group-focus-visible:opacity-0 group-focus-visible:blur-[4px] motion-reduce:transition-none">
        <span className="size-2 shrink-0" aria-hidden="true" />
        {children}
      </span>
      <span aria-hidden="true" data-hover-active className="pointer-events-none absolute inset-0 z-10 flex translate-y-[70%] items-center justify-center gap-2 text-primary-foreground opacity-0 transition-[opacity,translate] duration-500 ease-out group-hover:translate-y-0 group-hover:opacity-100 group-hover:delay-[60ms] group-focus-visible:translate-y-0 group-focus-visible:opacity-100 group-focus-visible:delay-[60ms] motion-reduce:transition-none">
        {children}
        {endIcon && <span className="flex -translate-x-1.5 items-center opacity-0 transition-[opacity,translate] duration-500 ease-out group-hover:translate-x-0 group-hover:opacity-100 group-hover:delay-[160ms] group-focus-visible:translate-x-0 group-focus-visible:opacity-100 group-focus-visible:delay-[160ms] motion-reduce:transition-none">{endIcon}</span>}
      </span>
    </Button>
  )
}
