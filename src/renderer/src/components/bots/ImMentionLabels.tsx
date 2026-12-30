/** Display snapshots only. Text offsets and send targets stay independent of the names. */
export function ImMentionLabels({ labels }: { labels?: string[] }) {
  if (!labels?.length) return null
  return (
    <span className="bot-inline-mention" data-chat-search-ignore>
      {labels.map(label => "@" + label).join(" ")}{" "}
    </span>
  )
}
