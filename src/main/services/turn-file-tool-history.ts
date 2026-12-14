import path from "node:path"
import type { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { isStreamedToolResultCopySql } from "../thread-message-hydration/tool-replay-evidence"
import { INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX } from "../../shared/graph-transcript-boundary"
import { hasCompactFileMutationReceipt } from "../../shared/turn-file-changes"
import { CREATION_TOOL_PATCH_KEY, safeRelativePath } from "./turn-file-schema"

type HistoryDb = Pick<NativeSqliteAdapter, "exec">
const initialNotificationBoundary = `${INITIAL_NOTIFICATION_TRANSCRIPT_BOUNDARY_ID_PREFIX}*`

export function findToolFileResult(
  db: HistoryDb,
  thread: string,
  messageId: string,
  toolCallId: string,
  ordinal: number
) {
  return db.exec(
    `WITH next_result AS (
       SELECT ordinal,message_id,is_error,status,created_at FROM thread_messages AS copy
       WHERE thread_id=? AND tool_call_id=? AND role='tool' AND (ordinal,message_id)>(?,?)
         AND NOT (${isStreamedToolResultCopySql})
       ORDER BY ordinal,message_id LIMIT 1
     )
     SELECT COALESCE(is_error,0)=1 OR COALESCE(status='error',0), created_at, message_id, ordinal
     FROM next_result WHERE NOT EXISTS (
       SELECT 1 FROM thread_messages AS boundary
       WHERE boundary.thread_id=? AND (boundary.ordinal,boundary.message_id)>(?,?)
         AND (boundary.ordinal,boundary.message_id)<(next_result.ordinal,next_result.message_id)
         AND (boundary.role='user' OR (boundary.role='assistant' AND boundary.tool_calls_json IS NOT NULL
           AND CASE WHEN json_valid(boundary.tool_calls_json) THEN EXISTS (
             SELECT 1 FROM json_each(boundary.tool_calls_json) AS call
             WHERE CASE WHEN call.type='object' THEN json_extract(call.value,'$.id') END=?
           ) ELSE 1 END))
     )`,
    [thread, toolCallId, ordinal, messageId, thread, ordinal, messageId, toolCallId]
  )[0]?.values[0]
}

/** Find the original file-change turn, if this tool ran on behalf of a user turn. */
export function findToolFileTurn(
  db: HistoryDb,
  thread: string,
  messageId: string,
  ordinal: number
): string | null | undefined {
  const row = db.exec(
    `WITH preceding AS (
       SELECT message_id,ordinal FROM thread_messages
       WHERE thread_id=? AND role='user' AND (ordinal,message_id)<(?,?)
       ORDER BY ordinal DESC,message_id DESC LIMIT 1
     )
     SELECT COALESCE((
       SELECT turn FROM turn_file_guidance WHERE thread=? AND last_guide=preceding.message_id
     ), (
       SELECT turn FROM turn_file_changes WHERE thread=? AND turn=preceding.message_id LIMIT 1
     ), (
       SELECT guidance.turn FROM turn_file_guidance AS guidance
       CROSS JOIN thread_messages AS origin CROSS JOIN thread_messages AS guide
       WHERE guidance.thread=? AND origin.thread_id=guidance.thread AND origin.message_id=guidance.turn
         AND guide.thread_id=guidance.thread AND guide.message_id=guidance.last_guide
         AND origin.role='user' AND guide.role='user'
         AND (origin.ordinal,origin.message_id)<=(preceding.ordinal,preceding.message_id)
         AND (guide.ordinal,guide.message_id)>=(preceding.ordinal,preceding.message_id)
       ORDER BY origin.ordinal DESC,origin.message_id DESC LIMIT 1
     ), preceding.message_id),
       EXISTS (
         SELECT 1 FROM thread_graph_transcript_boundaries AS boundary
         WHERE boundary.thread_id=? AND boundary.ordinal>preceding.ordinal
           AND boundary.ordinal<=? AND boundary.graph_user_id GLOB ?
       )
     FROM preceding`,
    [
      thread,
      ordinal,
      messageId,
      thread,
      thread,
      thread,
      thread,
      ordinal,
      initialNotificationBoundary
    ]
  )[0]?.values[0]
  if (!row || typeof row[0] !== "string" || !row[0] || row[0].length > 512 || row[0].includes("\0"))
    return undefined
  return row[1] === 1 ? null : row[0]
}

export interface ArchivedToolOccurrence {
  messageId: string
  toolCallId: string
  name: string
  createdAt: number
  resultCreatedAt: number
  resultId: string
  resultOrdinal: number
}

export interface ArchivedToolFile {
  root: string
  relative: string
  id: number
  patchKey: string
  added: number
  removed: number
  netAdded: number | null
  netRemoved: number | null
}

/** Match captured paths to successful exchanges without granting access to live files. */
export function findArchivedToolFiles(
  db: HistoryDb,
  thread: string,
  turn: string,
  requests: readonly ArchivedToolOccurrence[]
): (ArchivedToolFile | undefined)[] {
  // Extract assistant identities once through the last requested result. The
  // occurrence-specific checks below only scan the extracted fields.
  const archived =
    db.exec(
      `WITH requested AS MATERIALIZED (
       SELECT key AS request_index, json_extract(value,'$.messageId') AS message_id,
              json_extract(value,'$.toolCallId') AS call_id, json_extract(value,'$.resultId') AS result_id,
              json_extract(value,'$.resultOrdinal') AS result_ordinal,
              json_extract(value,'$.createdAt') AS created_at,
              json_extract(value,'$.resultCreatedAt') AS result_created_at
       FROM json_each(?)
     ), origin AS MATERIALIZED (
       SELECT thread_id, message_id, ordinal FROM thread_messages
       WHERE thread_id=? AND message_id=? AND role='user'
     ), next_visible_user AS MATERIALIZED (
       SELECT next_user.ordinal, next_user.message_id
       FROM origin
       LEFT JOIN turn_file_guidance AS guidance ON guidance.thread=origin.thread_id AND guidance.turn=origin.message_id
       LEFT JOIN thread_messages AS guide ON guide.thread_id=origin.thread_id
         AND guide.message_id=guidance.last_guide AND guide.role='user'
       CROSS JOIN thread_messages AS next_user
       WHERE next_user.thread_id=origin.thread_id AND next_user.role='user'
         AND (next_user.ordinal,next_user.message_id)>
           (COALESCE(guide.ordinal,origin.ordinal),COALESCE(guide.message_id,origin.message_id))
       ORDER BY next_user.ordinal,next_user.message_id LIMIT 1
     ), turn_end AS MATERIALIZED (
       SELECT (SELECT ordinal FROM next_visible_user) AS user_ordinal,
              (SELECT message_id FROM next_visible_user) AS user_message_id,
              (SELECT MIN(boundary.ordinal) FROM thread_graph_transcript_boundaries AS boundary
               WHERE boundary.thread_id=origin.thread_id AND boundary.ordinal>origin.ordinal
                 AND boundary.graph_user_id GLOB ?) AS notification_ordinal
       FROM origin
     ), assistant_calls AS MATERIALIZED (
       SELECT other.message_id, other.ordinal,
              json_extract(call.value,'$.id') AS call_id, json_extract(call.value,'$.name') AS tool_name
       FROM origin
       CROSS JOIN thread_messages AS other
       CROSS JOIN json_each(CASE WHEN json_valid(other.tool_calls_json) THEN other.tool_calls_json ELSE '[]' END) AS call
       WHERE other.thread_id=origin.thread_id AND other.role='assistant'
         AND other.ordinal BETWEEN origin.ordinal AND (SELECT max(result_ordinal) FROM requested)
         AND call.type='object'
     )
     SELECT request.request_index, capture.event,file.path,file.id,file.root,file.added,file.removed,
            json_extract(capture.edit_counts,'$.added'),json_extract(capture.edit_counts,'$.removed'),
            json_extract(capture.edit_counts,'$.capturedAt'),
            CASE WHEN json_valid(result.content_json) THEN json_extract(result.content_json,'$') END,
            -- Old receipts only have millisecond timestamps. Resolve a tie from a
            -- bounded transcript neighborhood, keeping every capture for duplicate detection.
            CASE WHEN json_extract(capture.edit_counts,'$.capturedAt')=request.result_created_at
              AND request.result_ordinal >= (
                SELECT ordinal FROM thread_messages
                WHERE thread_id=origin.thread_id AND role='assistant' ORDER BY ordinal DESC LIMIT 1
              ) - 128
              THEN NOT EXISTS (
                SELECT 1 FROM assistant_calls AS peer
                WHERE peer.ordinal<=request.result_ordinal AND peer.tool_name='task'
              ) AND NOT EXISTS (
                SELECT 1 FROM thread_messages AS later
                WHERE later.thread_id=origin.thread_id AND later.role='assistant'
                  AND (later.ordinal,later.message_id)>(result.ordinal,result.message_id)
                  AND (typeof(later.created_at)<>'integer' OR later.created_at<=request.result_created_at)
                  AND later.tool_calls_json IS NOT NULL
                  AND CASE WHEN json_valid(later.tool_calls_json) THEN EXISTS (
                    SELECT 1 FROM json_each(later.tool_calls_json) AS tool WHERE tool.type='object'
                      AND (json_extract(tool.value,'$.id')=request.call_id OR json_extract(tool.value,'$.name')='task')
                  ) ELSE 1 END
              ) ELSE 0 END
     FROM origin
     CROSS JOIN turn_file_capture_events AS capture
     JOIN requested AS request ON request.call_id=CASE WHEN json_valid(capture.edit_counts)
       THEN json_extract(capture.edit_counts,'$.call') END
     JOIN thread_messages AS result ON result.thread_id=capture.thread AND result.message_id=request.result_id
     LEFT JOIN turn_file_changes AS file ON file.thread=capture.thread AND file.turn=capture.turn
       AND file.path=CASE WHEN json_valid(capture.edit_counts) THEN json_extract(capture.edit_counts,'$.path') END
     WHERE capture.thread=origin.thread_id AND capture.turn=origin.message_id AND capture.state='recorded'
       -- Independent turns can reuse the provider ID. Keep duplicate results
       -- in the same turn (including guidance), or overlapping times, ambiguous.
       AND NOT EXISTS (
         SELECT 1 FROM thread_messages AS copy CROSS JOIN turn_end
         WHERE copy.thread_id=origin.thread_id AND copy.role='tool' AND copy.tool_call_id=request.call_id
           AND copy.message_id<>request.result_id AND NOT (${isStreamedToolResultCopySql})
           AND (
             ((copy.ordinal,copy.message_id)>(origin.ordinal,origin.message_id) AND
               (turn_end.user_ordinal IS NULL OR
                 (copy.ordinal,copy.message_id)<(turn_end.user_ordinal,turn_end.user_message_id)) AND
               (turn_end.notification_ordinal IS NULL OR copy.ordinal<turn_end.notification_ordinal))
             OR typeof(copy.created_at)<>'integer'
             OR CASE WHEN (copy.ordinal,copy.message_id)<(request.result_ordinal,request.result_id)
               THEN copy.created_at>=request.created_at ELSE copy.created_at<=request.result_created_at END
           )
       )
       AND NOT EXISTS (
         SELECT 1 FROM assistant_calls AS other WHERE other.ordinal<=request.result_ordinal AND (
           (other.call_id=request.call_id AND other.message_id<>request.message_id) OR
           (other.tool_name='task' AND other.message_id=request.message_id)
         )
       )`,
      [JSON.stringify(requests), thread, turn, initialNotificationBoundary]
    )[0]?.values ?? []
  const unique = new Set<number>()
  const files: (ArchivedToolFile | undefined)[] = requests.map(() => undefined)
  for (const [
    index,
    eventId,
    relative,
    id,
    root,
    netAdded,
    netRemoved,
    added,
    removed,
    capturedAt,
    receiptText,
    unambiguousTie
  ] of archived) {
    if (typeof index !== "number") continue
    if (unique.has(index)) {
      files[index] = undefined
      continue
    }
    unique.add(index)
    const { name, createdAt, resultCreatedAt } = requests[index]
    if (
      typeof relative === "string" &&
      safeRelativePath(relative) &&
      typeof id === "number" &&
      typeof root === "string" &&
      path.isAbsolute(root) &&
      !root.includes("\0") &&
      typeof eventId === "string" &&
      typeof capturedAt === "number" &&
      createdAt <= capturedAt &&
      (capturedAt < resultCreatedAt || (capturedAt === resultCreatedAt && unambiguousTie === 1)) &&
      typeof added === "number" &&
      Number.isSafeInteger(added) &&
      added >= 0 &&
      typeof removed === "number" &&
      Number.isSafeInteger(removed) &&
      removed >= 0 &&
      hasCompactFileMutationReceipt(name, receiptText)
    ) {
      const patchKey = name === "write_file" ? CREATION_TOOL_PATCH_KEY : eventId
      files[index] = {
        root,
        relative,
        id,
        patchKey,
        added,
        removed,
        netAdded: typeof netAdded === "number" ? netAdded : null,
        netRemoved: typeof netRemoved === "number" ? netRemoved : null
      }
    }
  }
  return files
}
