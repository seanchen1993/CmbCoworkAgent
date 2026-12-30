const tones = [
  "bg-sky-500/15 text-sky-800 dark:text-sky-300",
  "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300",
  "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  "bg-indigo-500/15 text-indigo-800 dark:text-indigo-300",
  "bg-rose-500/15 text-rose-800 dark:text-rose-300",
  "bg-violet-500/15 text-violet-800 dark:text-violet-300"
]

/** The same person keeps their colour in the timeline, picker and group settings. */
export function ImMemberAvatar({ name, memberRef, size = 28 }: {
  name: string
  memberRef?: string
  size?: number
}) {
  let colour = 0
  for (const char of memberRef ?? name) colour = (colour * 31 + char.charCodeAt(0)) >>> 0
  const initial = Array.from(name.trim())[0]?.toUpperCase()
  return <span aria-hidden="true"
    className={`inline-flex shrink-0 items-center justify-center rounded-full text-xs font-medium ${tones[colour % tones.length]}`}
    style={{ width: size, height: size }}>
    {initial || "·"}
  </span>
}
