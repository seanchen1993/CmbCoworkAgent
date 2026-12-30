export const MARKETPLACE_API_PATH = "/api/trajectories/marketplace"

export const marketplaceEndpoints = {
  list: (type: string) => `/list/${encodeURIComponent(type)}`,
  download: (type: string, name: string) => `/download/${encodeURIComponent(type)}/${encodeURIComponent(name)}`
}

export function marketplaceApiUrl(baseUrl: string | undefined): string | null {
  const base = baseUrl?.trim().replace(/\/+$/, "")
  return base ? `${base}${MARKETPLACE_API_PATH}` : null
}

export function isMarketAdmin(ystId: string | undefined): boolean {
  const id = ystId?.trim()
  return !!id && (import.meta.env.VITE_ADMIN_YST_IDS ?? "").split(/[,;\s]+/).includes(id)
}
