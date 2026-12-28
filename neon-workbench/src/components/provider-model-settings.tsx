import { useState } from "react"
import { ChevronDown, Plus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { NativeSelect } from "@/components/ui/native-select"
import type { ProviderModel, ProviderProtocol } from "./provider-editor"
import { testCapabilities } from "./provider-diagnostics"

const SUPPORTED_RESOLUTION_ORDER = ["512", "1", "2", "4", "8"] as const
function normalizeResolutionTier(value: string): string {
  const raw = String(value || "").trim().toLowerCase().replace(/px$/, "").replace(/k$/, "")
  if (raw === "0.5" || raw === "512") return "512"
  if (["1", "2", "4", "8"].includes(raw)) return raw
  return ""
}
function resolutionLabel(value: string): string {
  const normalized = normalizeResolutionTier(value)
  if (normalized === "512") return "0.5K"
  if (normalized) return `${normalized}K`
  return String(value || "").trim().toUpperCase()
}
function resolutionKey(value: string): string {
  const normalized = normalizeResolutionTier(value)
  return normalized || `raw:${String(value || "").trim().toUpperCase()}`
}
export function ModelConfiguration({ model, protocols, protocolLabel, availableResolutions, resolutionError, disabled, onChange, onValidity }: { model: ProviderModel; protocols: ProviderProtocol[]; protocolLabel: string; availableResolutions: string[]; resolutionError?: string; disabled: boolean; onChange: (patch: Partial<ProviderModel>) => void; onValidity: (valid: boolean) => void }) {
  const [advanced, setAdvanced] = useState(false)
  const [custom, setCustom] = useState("")
  const [customError, setCustomError] = useState("")
  const [removedKeys, setRemovedKeys] = useState<string[]>([])
  const selected: string[] = Array.isArray(model.metadata?.resolutions) ? model.metadata.resolutions.map(String) : []
  const explicitResolutions = model.metadata?.resolutionsExplicit === true
  const removedSet = new Set(removedKeys)
  const defaultSelected = (() => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const raw of availableResolutions) {
      const normalized = normalizeResolutionTier(raw)
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      out.push(normalized)
    }
    return out
  })()
  const effectiveSelected = explicitResolutions || selected.length > 0 ? selected : defaultSelected
  const values = new Map<string, { value: string; label: string; removable: boolean }>()
  for (const raw of availableResolutions) {
    const trimmed = String(raw || "").trim()
    if (!trimmed) continue
    const key = resolutionKey(trimmed)
    if (removedSet.has(key)) continue
    const normalized = normalizeResolutionTier(trimmed)
    values.set(key, { value: normalized || trimmed, label: resolutionLabel(trimmed), removable: true })
  }
  for (const raw of selected) {
    const trimmed = String(raw || "").trim()
    if (!trimmed) continue
    const key = resolutionKey(trimmed)
    const normalized = normalizeResolutionTier(trimmed)
    values.set(key, { value: normalized || trimmed, label: resolutionLabel(trimmed), removable: true })
  }
  const orderedEntries = [...values.entries()].sort(([leftKey], [rightKey]) => {
    const leftIdx = SUPPORTED_RESOLUTION_ORDER.indexOf(leftKey as typeof SUPPORTED_RESOLUTION_ORDER[number])
    const rightIdx = SUPPORTED_RESOLUTION_ORDER.indexOf(rightKey as typeof SUPPORTED_RESOLUTION_ORDER[number])
    if (leftIdx >= 0 && rightIdx >= 0) return leftIdx - rightIdx
    if (leftIdx >= 0) return -1
    if (rightIdx >= 0) return 1
    return leftKey.localeCompare(rightKey)
  })
  const selectedKeys = new Set(effectiveSelected.map(resolutionKey))
  function resolutions(next: string[]) {
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const item of next) {
      const normalized = normalizeResolutionTier(item)
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      deduped.push(normalized)
    }
    deduped.sort((a, b) => SUPPORTED_RESOLUTION_ORDER.indexOf(a as typeof SUPPORTED_RESOLUTION_ORDER[number]) - SUPPORTED_RESOLUTION_ORDER.indexOf(b as typeof SUPPORTED_RESOLUTION_ORDER[number]))
    onChange({ metadata: { ...model.metadata, resolutions: deduped, resolutionsExplicit: true } })
  }
  function removeResolution(key: string) {
    setRemovedKeys(previous => previous.includes(key) ? previous : [...previous, key])
    const remaining = effectiveSelected.filter(item => resolutionKey(item) !== key)
    resolutions(remaining)
    setCustomError("")
  }
  function resetResolutions() {
    setRemovedKeys([])
    setCustomError("")
    onChange({ metadata: { ...model.metadata, resolutions: [], resolutionsExplicit: false } })
  }
  function addResolution() {
    const added = custom.split(/[,，]/).map(value => value.trim()).filter(Boolean)
    if (!added.length) return
    const normalizedAdded: string[] = []
    for (const item of added) {
      const normalized = normalizeResolutionTier(item)
      if (!normalized) {
        setCustomError("请输入受支持的分辨率档位，如 0.5K、1K、2K、4K、8K。")
        return
      }
      normalizedAdded.push(normalized)
    }
    setRemovedKeys(previous => previous.filter(key => !normalizedAdded.includes(key)))
    const next = [...effectiveSelected, ...normalizedAdded]
    resolutions(next); setCustom(""); setCustomError("")
  }
  return <div className="space-y-4"><div><p className="mb-2 text-sm">模型能力</p><div className="flex flex-wrap gap-2">{testCapabilities.map(([capability, label]) => <Button key={capability} type="button" size="sm" variant={model.capabilities?.includes(capability) ? "secondary" : "outline"} className={model.capabilities?.includes(capability) ? "text-primary" : ""} aria-label={`${label} ${model.id}`} aria-pressed={Boolean(model.capabilities?.includes(capability))} disabled={disabled} onClick={() => onChange({ capabilities: model.capabilities?.includes(capability) ? model.capabilities.filter(value => value !== capability) : [...(model.capabilities || []), capability], metadata: { ...model.metadata, capabilitiesExplicit: true } })}>{label}</Button>)}</div></div>
    <div className="space-y-2"><div className="flex items-center justify-between gap-2"><p className="text-sm">支持的分辨率</p>{(explicitResolutions || removedKeys.length > 0) && <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs text-muted-foreground" aria-label={`恢复默认分辨率 ${model.id}`} disabled={disabled} onClick={resetResolutions}>恢复默认</Button>}</div><div className="flex flex-wrap gap-2">{orderedEntries.map(([key, entry]) => { const active = selectedKeys.has(key); return <div key={key} className="inline-flex items-center gap-0.5"><Button type="button" size="sm" variant={active ? "secondary" : "outline"} className={active ? "text-primary" : ""} aria-label={`分辨率 ${entry.label} ${model.id}`} aria-pressed={active} disabled={disabled} onClick={() => { if (!normalizeResolutionTier(entry.value)) { removeResolution(key); return } resolutions(active ? effectiveSelected.filter(item => resolutionKey(item) !== key) : [...effectiveSelected, entry.value]) }}>{entry.label}</Button><Button type="button" size="icon" variant="ghost" className="h-8 w-8 text-muted-foreground hover:text-destructive" title={`删除分辨率 ${entry.label}`} aria-label={`删除分辨率 ${entry.label} ${model.id}`} disabled={disabled} onClick={() => removeResolution(key)}><X className="size-3.5" /></Button></div> })}</div>
      {!orderedEntries.length && <p className="text-xs text-muted-foreground">尚未识别此模型支持的分辨率，可按服务商说明补充。</p>}{explicitResolutions && !effectiveSelected.length && availableResolutions.length > 0 && <p role="alert" className="text-xs text-destructive">已停用全部默认分辨率；可重新勾选、补充分辨率，或点击「恢复默认」。</p>}{resolutionError && <p role="alert" className="text-xs text-destructive">{resolutionError}</p>}
      <div className="flex gap-2"><Input className="min-w-0 flex-1" aria-label={`补充分辨率 ${model.id}`} placeholder="补充分辨率，如 0.5K、1K、2K、4K、8K" value={custom} disabled={disabled} onChange={event => { setCustom(event.target.value); if (customError) setCustomError("") }} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); addResolution() } }} /><Button type="button" variant="outline" aria-label={`添加分辨率 ${model.id}`} disabled={disabled || !custom.trim()} onClick={addResolution}><Plus className="size-4" />添加</Button></div>
      {customError && <p role="alert" className="text-xs text-destructive">{customError}</p>}<p className="text-xs text-muted-foreground">支持档位：0.5K、1K、2K、4K、8K；点击标签启用/停用，点击 × 可移除。</p>
    </div>
    <div className="flex flex-wrap items-center gap-2"><p className="min-w-0 flex-1 break-words text-xs text-muted-foreground">{model.metadata?.protocolOverride ? "手动适配" : "自动适配"}：{protocolLabel}</p><Button type="button" variant="ghost" aria-label={`高级设置 ${model.id}`} aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}><ChevronDown className="size-4" />高级设置</Button></div>
    <div hidden={!advanced} className="space-y-4 border-t border-border pt-4"><label className="block text-sm">协议覆盖（高级）<NativeSelect className="mt-2" aria-label={`模型协议 ${model.id}`} disabled={disabled} value={model.protocol || ""} onChange={event => onChange({ protocol: event.target.value, metadata: { ...model.metadata, protocolOverride: Boolean(event.target.value) } })}><option value="">自动匹配</option>{protocols.filter(item => item.modelVisible !== false).map(item => <option key={item.id} value={item.id}>{item.modelLabel || item.label || item.name || item.id}</option>)}{model.protocol && !protocols.some(item => item.id === model.protocol) && <option value={model.protocol}>{model.protocol}</option>}</NativeSelect></label><p className="text-xs text-muted-foreground">一般无需修改。仅在服务商要求特殊协议时覆盖，已有适配会保留。</p><ModelParameters model={model} disabled={disabled} onValidity={onValidity} onChange={value => onChange({ metadata: { ...model.metadata, parameterOverrides: value } })} /></div>
  </div>
}

function ModelParameters({ model, disabled, onChange, onValidity }: { model: ProviderModel; disabled: boolean; onValidity: (valid: boolean) => void; onChange: (value: Record<string, unknown>) => void }) {
  const [text, setText] = useState(JSON.stringify(model.metadata?.parameterOverrides || {}, null, 2))
  const [error, setError] = useState("")
  return <label className="block text-sm">默认参数（JSON）<Textarea aria-label={`默认参数 ${model.id}`} disabled={disabled} className="mt-2 min-h-24 font-mono" value={text} onChange={event => { setText(event.target.value); try { const value = JSON.parse(event.target.value || "{}"); if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(); setError(""); onValidity(true); onChange(value) } catch { onValidity(false); setError("请输入有效的 JSON 对象；修正后才能保存。") } }} /><span className="mt-1 block text-xs text-muted-foreground">使用当前模型支持的参数名称，例如 temperature、size、duration。</span>{error && <span role="alert" className="mt-1 block text-xs text-destructive">{error}</span>}</label>
}
