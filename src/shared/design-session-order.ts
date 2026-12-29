import type { DesignGroupMeta, SessionMeta } from "./managed-design-session"

/** Freeze the legacy update time once; later output must not move the session. */
export function withDesignSessionOrder(
  meta: SessionMeta,
  previousLastSubmittedAt?: number
): SessionMeta {
  return {
    ...meta,
    lastSubmittedAt: meta.lastSubmittedAt ?? previousLastSubmittedAt ?? meta.updatedAt ?? meta.createdAt
  }
}

export function compareDesignSessionOrder(left: SessionMeta, right: SessionMeta): number {
  return (
    (right.lastSubmittedAt ?? right.createdAt) - (left.lastSubmittedAt ?? left.createdAt) ||
    right.createdAt - left.createdAt ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  )
}

export function compareDesignPinned(left: { pinned?: boolean }, right: { pinned?: boolean }): number {
  return Number(!!right.pinned) - Number(!!left.pinned)
}

/** Compare members of one list. Position zero keeps automatic submission order.
 * Explicit moves append after that block. The first reorder numbers the whole section. */
export function compareDesignSessionPosition(left: SessionMeta, right: SessionMeta): number {
  return compareDesignPinned(left, right) ||
    (left.groupPosition ?? 0) - (right.groupPosition ?? 0) ||
    compareDesignSessionOrder(left, right)
}

export function compareDesignGroupOrder(left: DesignGroupMeta, right: DesignGroupMeta): number {
  return compareDesignPinned(left, right) || left.sortOrder - right.sortOrder ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}
