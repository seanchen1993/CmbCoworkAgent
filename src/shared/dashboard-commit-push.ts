export interface CommitPushTarget {
  eventId: string
  commitSha: string
  sapId?: string
  ystId?: string
}

export interface CommitPushPreview {
  ticket: string
  adoptionCount: number
  pendingAdoptions: number
  /** An existing push or a partially marked adoption already fixes the timestamp. */
  pushedAt?: string
}

export type CommitPushResult<T> = { success: true; data: T } | { success: false; error: string }

export interface CommitPushAdminApi {
  isCommitPushAdmin(): Promise<boolean>
  previewCommitPush(target: CommitPushTarget): Promise<CommitPushResult<CommitPushPreview>>
  markCommitPushed(
    ticket: string,
    pushedAt?: string
  ): Promise<CommitPushResult<{ updated: number }>>
}
