export const DESIGN_ATTACHMENT_IPC = {
  scope: "design:scope",
  attach: "design:attach-to-thread",
  list: "threads:list-design-attachments",
  revoke: "threads:revoke-design-attachment",
  inspect: "threads:inspect-design-attachments",
  renew: "threads:renew-design-attachment",
  changed: "threads:design-attachments-changed"
} as const
