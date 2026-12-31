import { randomUUID } from "node:crypto"
import path from "node:path"
import { getDb } from "../../db"
import type { DesignCommitReview } from "../../../shared/managed-design-session"
import { readCurrentTaskCommitBinding } from "../task-commit-binding"
import { readDesignConversation } from "./conversation-execution"

interface Review extends DesignCommitReview {
  sessionId: string
  owner: number
  workspaceRevision: number
  artifactRevision?: number
  absoluteFiles: ReadonlySet<string>
  expiresAt: number
}

const reviews = new Map<string, Review>()

export function createDesignCommitReview(
  input: Omit<Review, "reviewId" | "expiresAt">
): DesignCommitReview {
  for (const [key, review] of reviews) {
    if (
      review.expiresAt < Date.now() ||
      (review.owner === input.owner && review.sessionId === input.sessionId && !review.requestId)
    )
      reviews.delete(key)
  }
  const previous =
    input.requestId &&
    [...reviews.values()].find(
      (review) =>
        review.requestId === input.requestId &&
        review.owner === input.owner &&
        review.sessionId === input.sessionId &&
        review.bindingVersion === input.bindingVersion &&
        review.workspaceRevision === input.workspaceRevision
    )
  const review = previous || {
    ...input,
    reviewId: randomUUID(),
    expiresAt: Date.now() + 15 * 60_000
  }
  reviews.set(review.reviewId, review)
  const {
    reviewId,
    requestId,
    workspacePath,
    bindingVersion,
    worktreePath,
    files,
    message,
    repositories
  } = review
  return {
    reviewId,
    requestId,
    workspacePath,
    bindingVersion,
    worktreePath,
    files,
    message,
    repositories,
    committed: Boolean(readDesignCommitReviewReceipt(input.sessionId, reviewId))
  }
}

export function invalidateDesignCommitReviews(id: string): void {
  for (const [key, review] of reviews) {
    if (review.sessionId === id) reviews.delete(key)
  }
}

export function requireDesignCommitReview(reviewId: string, id: string, owner: number): Review {
  const review = reviews.get(reviewId)
  const scope = readDesignConversation(id)
  if (
    !review ||
    review.sessionId !== id ||
    review.owner !== owner ||
    review.expiresAt < Date.now() ||
    scope?.workspaceRevision !== review.workspaceRevision ||
    (review.artifactRevision !== undefined &&
      (scope?.busy || scope?.artifactRevision !== review.artifactRevision)) ||
    readCurrentTaskCommitBinding({ kind: "design", id })?.version !== review.bindingVersion
  ) {
    throw new Error("设计提交预览已失效，请重新打开")
  }
  return review
}

export function designReviewIncludes(review: Review, scope: string, file: string): boolean {
  return review.absoluteFiles.has(path.resolve(scope, file))
}

export function readDesignCommitReviewReceipt(id: string, reviewId: string) {
  const result = getDb().exec(
    `SELECT result FROM task_commit_receipts
    WHERE subject_kind = 'design' AND thread_id = ? AND call_id = ?`,
    [id, `review:${reviewId}`]
  )[0]?.values[0]?.[0]
  return typeof result === "string"
    ? (JSON.parse(result) as { commitSha: string; commitMessage: string; warning?: string })
    : null
}

export function recordDesignCommitReviewReceipt(
  review: Review,
  result: NonNullable<ReturnType<typeof readDesignCommitReviewReceipt>>
) {
  getDb().run(
    `INSERT INTO task_commit_receipts(subject_kind, thread_id, call_id, digest, result, recorded)
    VALUES ('design', ?, ?, ?, ?, 1) ON CONFLICT(subject_kind, thread_id, call_id) DO NOTHING`,
    [review.sessionId, `review:${review.reviewId}`, review.reviewId, JSON.stringify(result)]
  )
}
