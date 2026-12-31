import type { DesignPageAssetRef, DesignPageAssetRole } from "../../../../shared/design-assets"

const roles: Record<DesignPageAssetRole, string> = {
  "content-image": "内容图片",
  "brand-logo": "品牌标志",
  "product-photo": "产品照片",
  decorative: "装饰图片"
}

export function DesignPageAssetChips<Asset extends Omit<DesignPageAssetRef, "relativeSrc">>({ assets, onChange, notes, disabled }: {
  assets: readonly Asset[]
  onChange: (assets: Asset[]) => void
  notes?: boolean
  disabled?: boolean
}) {
  if (!assets.length) return null
  return <div className="flex flex-wrap gap-1 pb-1">
    {assets.map((asset) => (
      <div key={asset.assetId} className="flex min-w-0 items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--background-secondary)] px-2 py-1 text-xs text-[var(--foreground)]">
        <span className="max-w-36 truncate" title={`${asset.filename} · ${asset.width} × ${asset.height} · ${Math.ceil(asset.bytes / 1024)} KiB`}>{asset.filename}</span>
        <select disabled={disabled} aria-label={`${asset.filename} 用途`} className="cursor-pointer rounded bg-transparent text-xs text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground" value={asset.role ?? "content-image"} onChange={(event) => {
          const role = event.target.value as DesignPageAssetRole
          onChange(assets.map((item) => item.assetId === asset.assetId ? { ...item, role } : item))
        }}>
          {Object.entries(roles).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
        </select>
        {notes && <input aria-label={`${asset.filename} 备注`} placeholder="备注" maxLength={400}
          className="w-24 bg-transparent" disabled={disabled} value={asset.note ?? ""}
          onChange={(event) => onChange(assets.map((item) => item.assetId === asset.assetId
            ? { ...item, note: event.currentTarget.value } : item))} />}
        <button type="button" disabled={disabled} className="rounded px-1 text-[var(--muted-foreground)] transition-colors hover:bg-[var(--background-interactive)] hover:text-[var(--foreground)]" aria-label={`移除 ${asset.filename}`} onClick={() => onChange(assets.filter((item) => item.assetId !== asset.assetId))}>×</button>
      </div>
    ))}
  </div>
}
