import type { AttachmentQaRecord } from "../../../../shared/attachment-qa"

export function QaTurns({ record }: { record: AttachmentQaRecord }) {
  return record.turns.map((turn, i) => (
    <div key={i} data-testid="attachment-qa-turn" className="space-y-1 py-2">
      <p className="whitespace-pre-wrap font-medium">{turn.question}</p>
      <p className="whitespace-pre-wrap text-sm">{turn.answer}</p>
      {turn.status !== "answered" && (
        <p className="text-status-warning">
          {turn.status === "unknown"
            ? "结果未知，请核对。不会自动重发。"
            : turn.status === "failed"
              ? "回答失败。"
              : "已停止，已发送内容无法撤回。"}
        </p>
      )}
      <p className="text-muted-foreground">
        {record.recipient} ·{" "}
        {turn.evidence.length
          ? turn.evidence.join("、")
          : turn.status === "answered"
            ? "未读取附件正文或图片"
            : "没有已确认的读取位置"}
      </p>
    </div>
  ))
}
