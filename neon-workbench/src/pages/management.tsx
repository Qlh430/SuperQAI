import { useCallback, useEffect, useState } from "react"
import { Check, ChevronDown, Copy, Download, HardDrive, KeyRound, LogOut, Plus, RefreshCw, RotateCcw, Server, ShieldCheck, Trash2, Users } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"
import { Heading, Busy, Empty, ErrorPanel, Modal } from "@/components/workbench"
import { request, hostAction, publishModelsChanged } from "@/lib/api"
import { textList, textOf } from "@/lib/text"
import type { Preferences, User } from "@/lib/api"
import { AgentSettings, SkillsSettings, BackupSettings, LocalModelsSettings, ProtocolCenterSettings, WorkflowSettings } from "@/pages/advanced-settings"

type Props = { user: User | null; notify: (text: string) => void }
import { ProviderEditor } from "@/components/provider-editor"
import type { ProviderConnection, ProviderProtocol } from "@/components/provider-editor"
type Connection = ProviderConnection
type Protocol = ProviderProtocol
export function SettingsPage({ user, notify }: Props) {
  const [tab, setTab] = useState("appearance")
  const [preferences, setPreferences] = useState<Preferences | null>(null)
  const [providers, setProviders] = useState<Connection[]>([])
  const [protocols, setProtocols] = useState<Protocol[]>([])
  const [modelProtocols, setModelProtocols] = useState<Protocol[]>([])
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(true)
  const [saving, setSaving] = useState(false)
  const [editor, setEditor] = useState<Connection | null>(null)
  const admin = user?.role === "superadmin"
  const load = useCallback(async () => {
    setBusy(true); setError("")
    try {
      const preferenceData = await request<{ preferences: Preferences }>("/api/preferences")
      setPreferences(preferenceData.preferences)
      if (admin) {
        const [providerData, protocolData] = await Promise.all([request<{ providers: Connection[] }>("/api/providers"), request<{ protocols?: Protocol[]; platformProtocols?: Protocol[]; modelProtocols?: Protocol[] }>("/api/protocols")])
        setProviders(providerData.providers || [])
        setProtocols(protocolData.platformProtocols || protocolData.protocols || [])
        setModelProtocols(protocolData.modelProtocols || (protocolData.protocols || []).filter(item => item.modelVisible !== false))
      }
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }, [admin])
  const refreshModels = () => publishModelsChanged()
  useEffect(() => { void load() }, [load])
  const updateAppearance = async (patch: Partial<Preferences["appearance"]>) => {
    if (!preferences) return
    setSaving(true)
    try {
      const appearance = { ...preferences.appearance, ...patch, theme: "neon" }
      await request("/api/preferences", "PATCH", { appearance })
      setPreferences({ appearance })
      document.documentElement.dataset.motion = appearance.animations
      // Scale preserves layout viewport and uses rem-based component sizing.
      document.documentElement.style.fontSize = `${16 * appearance.scale}px`
      notify("外观设置已保存。")
    } catch (e) { notify((e as Error).message) } finally { setSaving(false) }
  }
  const edit = (provider?: Connection) => {
    setEditor(provider ? { ...provider, protocol: provider.protocol || (provider as Connection & { providerProtocol?: string }).providerProtocol || "openai" } : { id: "", name: "", baseUrl: "", protocol: "openai", enabled: true, models: [] })
  }
  return <><Heading title="设置" description="把外观、服务连接和运行状态放在同一处管理。" />
    <Tabs value={tab} onValueChange={value => setTab(String(value))} className="mb-6"><TabsList className="h-auto max-w-full flex-wrap justify-start gap-1"><TabsTrigger value="appearance">外观</TabsTrigger>{admin && <><TabsTrigger value="providers">模型服务</TabsTrigger><TabsTrigger value="protocols">协议中心</TabsTrigger><TabsTrigger value="models">本地模型</TabsTrigger><TabsTrigger value="agent">智能助手</TabsTrigger><TabsTrigger value="skills">技能</TabsTrigger><TabsTrigger value="workflow">工作流</TabsTrigger><TabsTrigger value="backup">备份</TabsTrigger></>}<TabsTrigger value="system">系统</TabsTrigger></TabsList></Tabs>
    {busy ? <Busy /> : error ? <ErrorPanel message={error} onRetry={() => void load()} /> : tab === "appearance" ? <Card className="max-w-3xl"><CardHeader><CardTitle>工作台外观</CardTitle><CardDescription>按你的阅读习惯调整界面大小与动效。</CardDescription></CardHeader><CardContent className="space-y-6">
      <div className="flex items-center justify-between gap-4 border-b border-border pb-5"><div><h2 className="text-sm font-medium">界面主题</h2><p className="mt-1 text-xs text-muted-foreground">近黑表面、绿色主行动、低干扰信息层级</p></div><Badge>Neon</Badge></div>
      <label className="flex items-center justify-between gap-4"><span className="text-sm">界面缩放</span><NativeSelect aria-label="界面缩放" className="w-32" value={preferences?.appearance.scale || 1} disabled={saving} onChange={e => void updateAppearance({ scale: Number(e.target.value) })}>{[0.75, 1, 1.25, 1.5, 1.75].map(v => <option key={v} value={v}>{v * 100}%</option>)}</NativeSelect></label>
      <div className="flex items-center justify-between gap-4"><div><h2 className="text-sm">减少动效</h2><p className="mt-1 text-xs text-muted-foreground">减少非必要的过渡与动画</p></div><Switch aria-label="减少动效" disabled={saving} checked={preferences?.appearance.animations === "reduced"} onCheckedChange={value => void updateAppearance({ animations: value ? "reduced" : "full" })} /></div>
    </CardContent></Card> : tab === "providers" ? <><div className="mb-4 flex justify-end"><Button onClick={() => edit()}><Plus className="size-4" />添加服务</Button></div>{providers.length ? <div className="grid gap-4 lg:grid-cols-2">{providers.map(provider => <Card key={provider.id}><CardHeader><div className="flex items-center justify-between gap-3"><CardTitle className="truncate text-base">{provider.name}</CardTitle><Switch aria-label={`启用 ${provider.name}`} checked={provider.enabled !== false} disabled={saving} onCheckedChange={async value => { setSaving(true); try { await request(`/api/providers/${encodeURIComponent(provider.id)}/enabled`, "POST", { enabled: value }); refreshModels(); await load() } catch (e) { notify((e as Error).message) } finally { setSaving(false) } }} /></div><CardDescription className="break-all">{provider.baseUrl || "本地服务"}，{provider.models?.length || 0} 个模型</CardDescription></CardHeader><CardContent><Button variant="outline" onClick={() => edit(provider)}>管理连接与模型</Button></CardContent></Card>)}</div> : <Empty icon={<Server />} title="尚未配置模型服务" description="添加兼容接口和模型后，可以开始生图与对话。" action={<Button onClick={() => edit()}>添加服务</Button>} />}</> : tab === "protocols" ? <ProtocolCenterSettings notify={notify} /> : tab === "models" ? <LocalModelsSettings notify={notify} /> : tab === "agent" ? <AgentSettings notify={notify} /> : tab === "skills" ? <SkillsSettings notify={notify} admin={admin} /> : tab === "workflow" ? <WorkflowSettings notify={notify} /> : tab === "backup" ? <BackupSettings notify={notify} /> : <SystemPage notify={notify} /> }
    {editor && <ProviderEditor key={editor.id || "new"} provider={editor} protocols={protocols} modelProtocols={modelProtocols} onClose={() => setEditor(null)} onSaved={load} notify={notify} />}</>
}

type UpdateStorageSummary = {
  busy?: boolean
  activeRuntime?: string
  previousRuntime?: string
  protectedRuntimes?: string[]
  protectedRuntimeBytes?: number
  cacheCount?: number
  cacheBytes?: number
  reclaimableRollbackCount?: number
  reclaimableRollbackBytes?: number
  reclaimableRuntimeCount?: number
  reclaimableRuntimeNames?: string[]
  reclaimableRuntimeBytes?: number
  failedRollbackCount?: number
  failedRollbackBytes?: number
  pinnedByFailedRuntimes?: string[]
  pinnedByFailedRuntimeBytes?: number
  safeReclaimableBytes?: number
  failedReclaimableBytes?: number
  totalReclaimableBytes?: number
}
type UpdateStorageCleanupResult = {
  freedBytes?: number
  removedCaches?: string[]
  removedRollbacks?: string[]
  removedRuntimes?: string[]
  summary?: UpdateStorageSummary | null
}
type HostBridge = {
  getAutostart?: () => Promise<{ enabled?: boolean }>
  setAutostart?: (enabled: boolean) => Promise<{ enabled?: boolean }>
  getUpdateStatus?: () => Promise<Record<string, unknown>>
  checkForUpdates?: () => Promise<Record<string, unknown>>
  downloadUpdate?: () => Promise<Record<string, unknown>>
  restartToUpdate?: () => Promise<Record<string, unknown>>
  getUpdateStorageSummary?: () => Promise<UpdateStorageSummary | null>
  cleanupUpdateStorage?: (options?: { includeFailedRollbacks?: boolean }) => Promise<UpdateStorageCleanupResult>
  onUpdateStatus?: (callback: (status: UpdateState) => void) => () => void
}
type UpdateState = Record<string, any> & { status?: string; currentVersion?: string; availableVersion?: string; progress?: number; error?: string; notes?: string; size?: number | null; fullSize?: number | null; updateMode?: string; fallbackToFull?: boolean; componentUpdate?: { changedCount?: number; totalCount?: number; downloadSize?: number } | null }
const updateLabels: Record<string, string> = { idle: "尚未检查", checking: "检查中", available: "发现更新", downloading: "下载中", downloaded: "已准备更新", preparing: "准备中", ready: "可以重启", restarting: "正在重启", updated: "更新完成", "rolled-back": "已回退上一版本", error: "更新异常", development: "开发环境", unavailable: "当前不可用", unpublished: "尚无可用更新", "up-to-date": "已是最新", up_to_date: "已是最新" }
function hostError(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  return /[\u4e00-\u9fff]/.test(message) ? message : "主机操作失败，请检查服务状态后重试。"
}
function updateSize(value: unknown) {
  const bytes = Number(value)
  if (!Number.isFinite(bytes) || bytes <= 0) return ""
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
function getHostBridge(): HostBridge | null {
  try {
    const hostWindow = (window.parent === window ? window : window.parent) as Window & { aiOsHost?: HostBridge }
    return hostWindow.aiOsHost || null
  } catch { return null /* Browser-only or cross-origin embedding has no desktop bridge. */ }
}
function lanUrlPriority(rawUrl: string): number {
  try {
    const host = new URL(rawUrl).hostname
    const parts = host.split(".").map(Number)
    if (parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
      const [a, b, , d] = parts
      if ((a === 198 && (b === 18 || b === 19)) || (a === 169 && b === 254)) return 3
      const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      if (isPrivate) return d === 1 ? 1 : 0
      if (a === 100 && b >= 64 && b <= 127) return 1
      return 2
    }
  } catch { /* fallback below */ }
  return 4
}
function rankLanUrls(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const unique = [...new Set(raw.map(item => String(item || "").trim()).filter(Boolean))]
  return unique.sort((left, right) => lanUrlPriority(left) - lanUrlPriority(right))
}
async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true } catch { /* fallback below */ }
  }
  try {
    const area = document.createElement("textarea")
    area.value = text
    area.setAttribute("readonly", "")
    area.style.position = "fixed"
    area.style.opacity = "0"
    document.body.appendChild(area)
    area.focus()
    area.select()
    const ok = document.execCommand("copy")
    area.remove()
    return ok
  } catch {
    return false
  }
}
function SystemPage({ notify }: { notify: (text: string) => void }) {
  const [copiedUrl, setCopiedUrl] = useState("")
  const [showOtherUrls, setShowOtherUrls] = useState(false)
  const [data, setData] = useState<Record<string, unknown> | null>(null)
  const [autostart, setAutostart] = useState(false)
  const [update, setUpdate] = useState<UpdateState | null>(null)
  const [storage, setStorage] = useState<UpdateStorageSummary | null>(null)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [includeFailed, setIncludeFailed] = useState(false)
  const [cleanupNotice, setCleanupNotice] = useState("")
  const [error, setError] = useState("")
  const [action, setAction] = useState("")
  const load = useCallback(async () => { setError(""); try { setData(await request("/api/system/health")) } catch (e) { setError(hostError(e)) } }, [])
  const refreshStorage = useCallback(async () => {
    const bridge = getHostBridge()
    if (!bridge?.getUpdateStorageSummary) return
    try { setStorage(await bridge.getUpdateStorageSummary()) } catch { /* Optional on older desktop shells. */ }
  }, [])
  useEffect(() => {
    void load()
    const bridge = getHostBridge()
    if (!bridge) return
    void Promise.allSettled([bridge.getAutostart?.(), bridge.getUpdateStatus?.(), bridge.getUpdateStorageSummary?.()]).then(([auto, current, summary]) => {
      if (auto.status === "fulfilled") setAutostart(Boolean(auto.value?.enabled))
      else setError("读取自动启动状态失败，请重新打开系统设置。")
      if (current.status === "fulfilled") setUpdate(current.value as UpdateState)
      else setError("读取应用更新状态失败，请重新打开系统设置。")
      if (summary.status === "fulfilled" && summary.value) setStorage(summary.value as UpdateStorageSummary)
    })
    return bridge.onUpdateStatus?.(status => {
      setUpdate(status)
      if (["ready", "idle", "updated", "up-to-date"].includes(status?.status || "")) void refreshStorage()
    })
  }, [load, refreshStorage])
  const runHostAction = async (name: string, fn?: () => Promise<Record<string, unknown>>) => {
    if (!fn) return
    setAction(name); setError("")
    try { setUpdate((await fn()) as UpdateState) } catch (e) { setError(hostError(e)) } finally { setAction("") }
  }
  const runStorageCleanup = async () => {
    const bridge = getHostBridge()
    if (!bridge?.cleanupUpdateStorage) return
    setAction("cleanup"); setError(""); setCleanupNotice("")
    try {
      const result = await bridge.cleanupUpdateStorage({ includeFailedRollbacks: includeFailed })
      if (result.summary) setStorage(result.summary)
      else await refreshStorage()
      const freed = updateSize(result.freedBytes)
      const count = (result.removedCaches?.length || 0) + (result.removedRollbacks?.length || 0) + (result.removedRuntimes?.length || 0)
      setCleanupNotice(count > 0 ? `已清理 ${count} 项历史更新文件${freed ? `，释放约 ${freed}` : ""}。当前与上一回退版本及用户数据保持不变。` : "当前没有可清理的历史更新缓存。")
      setCleanupOpen(false)
      setIncludeFailed(false)
    } catch (e) {
      setError(hostError(e))
    } finally {
      setAction("")
    }
  }
  const bridge = getHostBridge()
  const status = update?.status || "idle"
  const progress = Math.max(0, Math.min(100, Math.round(Number(update?.progress || 0) * 100)))
  const isComponentMode = Boolean(update?.componentUpdate?.changedCount) && update?.updateMode !== "full"
  const downloadLabel = isComponentMode ? "预计下载（增量组件更新）" : "预计下载（完整运行时包）"
  const showFallbackNotice = Boolean(update?.fallbackToFull) && ["downloading", "downloaded", "preparing", "ready"].includes(status)
  const hasReclaimable = Boolean(storage && ((storage.totalReclaimableBytes || 0) > 0 || (storage.cacheCount || 0) > 0 || (storage.reclaimableRollbackCount || 0) > 0 || (storage.reclaimableRuntimeCount || 0) > 0 || (storage.failedRollbackCount || 0) > 0))
  const plannedBytes = storage ? (storage.safeReclaimableBytes || 0) + (includeFailed ? (storage.failedReclaimableBytes || 0) : 0) : 0
  const lanUrls = rankLanUrls(data?.lanUrls)
  const fallbackLocalUrl = data?.port ? `http://127.0.0.1:${String(data.port)}` : (typeof window !== "undefined" ? window.location.origin : "")
  const primaryAccessUrl = lanUrls[0] || fallbackLocalUrl
  const extraAccessUrls = lanUrls.slice(1)
  const handleCopyUrl = async (url: string) => {
    if (!url) return
    const ok = await copyText(url)
    if (!ok) { setError("复制访问地址失败，请手动选中地址复制。"); return }
    setCopiedUrl(url)
    notify("工作台访问地址已复制。")
    window.setTimeout(() => setCopiedUrl(current => current === url ? "" : current), 2000)
  }
  const exportDiagnostics = async () => {
    if (action) return
    setAction("diagnostics"); setError("")
    try {
      const response = await fetch("/api/system/diagnostics/export?hours=24", { method: "GET", credentials: "same-origin" })
      if (!response.ok) {
        let message = "导出诊断日志失败，请稍后重试。"
        try { const body = await response.json(); if (body?.error) message = String(body.error) } catch {}
        throw new Error(message)
      }
      const blob = await response.blob()
      const disposition = response.headers.get("content-disposition") || ""
      const match = disposition.match(/filename="?([^";\r\n]+)"?/i)
      const fileName = match?.[1] || `BenDo-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.zip`
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = fileName
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
      notify("脱敏诊断日志已导出。")
    } catch (e) {
      setError(hostError(e))
    } finally {
      setAction("")
    }
  }
  return error && !data ? <ErrorPanel message={error} onRetry={() => void load()} /> : !data ? <Busy /> : <div className="grid gap-6 lg:grid-cols-2">
    <Card><CardHeader><CardTitle>运行状态</CardTitle><CardDescription>来自当前本机服务的状态信息</CardDescription></CardHeader><CardContent><dl className="space-y-3">{Object.entries(data).filter(([, v]) => typeof v !== "object").map(([key, value]) => <div key={key} className="flex justify-between gap-4 border-b border-border pb-3 text-sm"><dt className="text-muted-foreground">{{ status: "服务状态", version: "版本", uptime: "运行时长", ok: "服务可用", platform: "系统平台", port: "服务端口" }[key] || "运行信息"}</dt><dd className="break-all">{typeof value === "boolean" ? value ? "正常" : "异常" : String(value)}</dd></div>)}</dl>
      {primaryAccessUrl && <div className="mt-4 space-y-2.5 border-b border-border pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium">工作台访问地址</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">{lanUrls.length ? "将此地址复制给同局域网成员，即可在浏览器访问当前工作台。" : "未检测到局域网 IP，当前仅限本机访问。"}</p>
          </div>
          {lanUrls.length > 0 && <Badge variant="secondary">局域网</Badge>}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
          <Input readOnly aria-label="工作台访问地址" value={primaryAccessUrl} className="min-w-0 flex-1 font-mono text-xs" onFocus={e => e.currentTarget.select()} />
          <Button type="button" variant="outline" className="shrink-0" onClick={() => void handleCopyUrl(primaryAccessUrl)}>
            {copiedUrl === primaryAccessUrl ? <Check className="size-4 text-primary" /> : <Copy className="size-4" />}
            {copiedUrl === primaryAccessUrl ? "已复制" : "复制地址"}
          </Button>
        </div>
        {extraAccessUrls.length > 0 && <div className="pt-1">
          <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs text-muted-foreground" aria-expanded={showOtherUrls} onClick={() => setShowOtherUrls(value => !value)}>
            <ChevronDown className={`size-3.5 transition-transform ${showOtherUrls ? "rotate-180" : ""}`} />
            其他网卡地址（{extraAccessUrls.length}）
          </Button>
          {showOtherUrls && <div className="mt-2 space-y-2">{extraAccessUrls.map(url => <div key={url} className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
            <Input readOnly aria-label={`备用访问地址 ${url}`} value={url} className="min-w-0 flex-1 font-mono text-xs text-muted-foreground" onFocus={e => e.currentTarget.select()} />
            <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={() => void handleCopyUrl(url)}>
              {copiedUrl === url ? <Check className="size-3.5 text-primary" /> : <Copy className="size-3.5" />}
              {copiedUrl === url ? "已复制" : "复制"}
            </Button>
          </div>)}</div>}
        </div>}
      </div>}
      <Button className="mt-5" variant="outline" onClick={() => void load()}><RefreshCw className="size-4" />刷新状态</Button></CardContent></Card>
    <Card><CardHeader><CardTitle>主机管理</CardTitle><CardDescription>仅影响运行 BenDo 的这台 Windows 主机。</CardDescription></CardHeader><CardContent className="space-y-5">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex items-center justify-between gap-4"><div><h3 className="text-sm font-medium">开机自动启动</h3><p className="mt-1 text-xs leading-5 text-muted-foreground">登录 Windows 后自动运行主机服务，关闭不会停止当前服务。</p></div><Switch aria-label="开机自动启动" checked={autostart} disabled={!bridge?.setAutostart || action === "autostart"} onCheckedChange={async enabled => { if (!bridge?.setAutostart) return; setAction("autostart"); try { const next = await bridge.setAutostart(enabled); setAutostart(Boolean(next.enabled)); } catch (e) { setError(hostError(e)) } finally { setAction("") } }} /></div>
      <div className="border-t border-border pt-5"><div className="flex items-start justify-between gap-4"><div><h3 className="text-sm font-medium">在线更新</h3><p className="mt-1 text-xs leading-5 text-muted-foreground">{bridge ? "下载完成后可在空闲时重启应用完成更新。" : "当前运行环境不提供桌面更新桥接。"}</p></div><span className="rounded-full bg-secondary px-2 py-1 text-xs text-muted-foreground">{updateLabels[status] || "状态待确认"}</span></div>{update && <div className="mt-4 grid gap-2 text-xs text-muted-foreground"><div className="flex justify-between gap-4"><span>当前版本</span><strong className="text-foreground">{update.currentVersion || "—"}</strong></div>{update.availableVersion && <div className="flex justify-between gap-4"><span>可用版本</span><strong className="text-primary">{update.availableVersion}</strong></div>}{["available", "downloading", "downloaded", "preparing", "ready"].includes(status) && updateSize(update.size) && <div className="flex justify-between gap-4"><span>{downloadLabel}</span><strong className="text-foreground">{updateSize(update.size)}{isComponentMode && update.componentUpdate?.changedCount && update.componentUpdate.totalCount ? ` · ${update.componentUpdate.changedCount}/${update.componentUpdate.totalCount} 个组件` : ""}</strong></div>}{showFallbackNotice && <p className="rounded-md bg-secondary/60 px-2.5 py-2 text-xs leading-5 text-muted-foreground">已自动切换为完整官方安装包（约 {updateSize(update.fullSize || update.size) || "完整运行环境"}），仍执行完整 SHA-256 与兼容性校验。</p>}{["downloading", "downloaded", "preparing", "ready"].includes(status) && <div className="space-y-2"><div className="flex justify-between gap-4 text-xs text-muted-foreground"><span>{status === "downloading" ? "下载更新" : status === "preparing" ? "准备安装" : "更新进度"}</span><strong className="text-foreground">{progress}%</strong></div><progress className="h-2 w-full accent-primary" max="100" value={progress} aria-label="更新进度" aria-valuenow={progress} aria-valuetext={`${progress}%`}>{progress}%</progress></div>}{update.error && <p className="text-destructive" role="alert">{hostError(update.error)}</p>}{update.notes && <p className="whitespace-pre-line">{update.notes}</p>}</div>}<div className="mt-4 flex flex-wrap gap-3">{bridge?.checkForUpdates && !["checking", "downloading", "preparing", "restarting"].includes(status) && <Button variant="outline" disabled={Boolean(action)} onClick={() => void runHostAction("check", bridge.checkForUpdates)}><RefreshCw className="size-4" />检查更新</Button>}{bridge?.downloadUpdate && status === "available" && <Button disabled={Boolean(action)} onClick={() => void runHostAction("download", bridge.downloadUpdate)}><Download className="size-4" />下载并准备更新</Button>}{bridge?.restartToUpdate && ["downloaded", "ready"].includes(status) && <Button disabled={Boolean(action)} onClick={() => void runHostAction("restart", bridge.restartToUpdate)}><RotateCcw className="size-4" />重启并完成更新</Button>}</div></div>
      <div className="border-t border-border pt-5">
        <div className="flex items-start justify-between gap-4"><div><h3 className="text-sm font-medium">诊断日志</h3><p className="mt-1 text-xs leading-5 text-muted-foreground">导出近 24 小时脱敏运行日志、前端报错与失败任务摘要（不含 API 密钥、提示词与原图），方便排查问题。</p></div><Badge variant="secondary">已脱敏</Badge></div>
        <div className="mt-4 flex flex-wrap gap-3">
          <Button type="button" variant="outline" size="sm" disabled={Boolean(action)} onClick={() => void exportDiagnostics()}><Download className="size-3.5" />{action === "diagnostics" ? "正在打包导出…" : "导出诊断日志"}</Button>
        </div>
      </div>
      {bridge?.getUpdateStorageSummary && storage && <div className="border-t border-border pt-5">
        <div className="flex items-start justify-between gap-4"><div><h3 className="flex items-center gap-1.5 text-sm font-medium"><HardDrive className="size-4 text-muted-foreground" />更新存储与旧版本</h3><p className="mt-1 text-xs leading-5 text-muted-foreground">保留当前版本与上一可用回退版本，绝不触碰项目、画布与媒体数据。</p></div><span className="rounded-full bg-secondary px-2 py-1 text-xs text-muted-foreground">{hasReclaimable ? `可释放 ${updateSize(storage.totalReclaimableBytes) || "少量空间"}` : "空间整洁"}</span></div>
        <div className="mt-4 grid gap-2 text-xs text-muted-foreground">
          <div className="flex justify-between gap-4"><span>保留版本（{storage.protectedRuntimes?.length || 0} 套）</span><strong className="text-foreground">{updateSize(storage.protectedRuntimeBytes) || "—"}</strong></div>
          <div className="flex justify-between gap-4"><span>可清理更新缓存与旧版本</span><strong className="text-foreground">{updateSize(storage.safeReclaimableBytes) || "0 MB"}</strong></div>
          {(storage.failedRollbackCount || 0) > 0 && <div className="flex justify-between gap-4"><span>历史失败回滚快照（{storage.failedRollbackCount} 份{(storage.pinnedByFailedRuntimes?.length || 0) > 0 ? `，关联 ${storage.pinnedByFailedRuntimes?.length} 个旧版本` : ""}）</span><strong className="text-foreground">{updateSize(storage.failedReclaimableBytes) || "—"}</strong></div>}
          {cleanupNotice && <p className="rounded-md bg-secondary/60 px-2.5 py-2 text-xs leading-5 text-foreground">{cleanupNotice}</p>}
        </div>
        <div className="mt-4 flex flex-wrap gap-3">
          <Button variant="outline" size="sm" disabled={Boolean(action)} onClick={() => void refreshStorage()}><RefreshCw className="size-3.5" />重新统计</Button>
          {bridge.cleanupUpdateStorage && <Button variant="outline" size="sm" disabled={Boolean(action) || Boolean(storage.busy) || !hasReclaimable || ["downloading", "preparing", "restarting"].includes(status)} onClick={() => { setIncludeFailed(false); setCleanupOpen(true) }}><Trash2 className="size-3.5" />清理更新缓存与旧版本</Button>}
        </div>
      </div>}
    </CardContent></Card>
    <Modal open={cleanupOpen} title="清理更新缓存与旧版本" description="仅清理 .ai-runtime 中的历史更新冗余文件，始终保留当前版本、上一回退版本及全部用户数据。" onClose={() => { if (action !== "cleanup") setCleanupOpen(false) }}>
      <div className="space-y-4 text-sm">
        <div className="space-y-2 rounded-lg border border-border bg-secondary/30 p-3 text-xs text-muted-foreground">
          <div className="flex justify-between gap-4"><span>常规更新缓存与旧版本</span><strong className="text-foreground">{updateSize(storage?.safeReclaimableBytes) || "0 MB"}</strong></div>
          {(storage?.failedRollbackCount || 0) > 0 && <div className="flex justify-between gap-4"><span>历史失败回滚快照及关联旧版本</span><strong className="text-foreground">{updateSize(storage?.failedReclaimableBytes) || "0 MB"}</strong></div>}
          <div className="flex justify-between gap-4 border-t border-border pt-2"><span>本次预计释放</span><strong className="text-primary">{updateSize(plannedBytes) || "0 MB"}</strong></div>
        </div>
        {(storage?.failedRollbackCount || 0) > 0 && <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-3">
          <div className="space-y-1">
            <p className="text-xs font-medium text-foreground">同时清理历史失败回滚快照（{storage?.failedRollbackCount} 份）</p>
            <p className="text-xs leading-5 text-muted-foreground">确认当前版本运行正常且无需从历史失败记录恢复数据后再开启；将一并释放被其锁定的旧程序版本（{storage?.pinnedByFailedRuntimes?.join("、") || "无额外版本"}）。</p>
          </div>
          <Switch aria-label="同时清理历史失败回滚快照" checked={includeFailed} disabled={action === "cleanup"} onCheckedChange={setIncludeFailed} />
        </div>}
        <div className="flex justify-end gap-3">
          <Button variant="outline" disabled={action === "cleanup"} onClick={() => setCleanupOpen(false)}>取消</Button>
          <Button disabled={action === "cleanup" || (plannedBytes <= 0 && !includeFailed && (storage?.cacheCount || 0) === 0 && (storage?.reclaimableRollbackCount || 0) === 0 && (storage?.reclaimableRuntimeCount || 0) === 0)} onClick={() => void runStorageCleanup()}>{action === "cleanup" ? "正在清理…" : "确认清理"}</Button>
        </div>
      </div>
    </Modal>
  </div>
}

// 首次登录的临时密码必须换掉，密码规则在这里和宿主的“修改登录密码”保持同一套文字。
// 表单加 noValidate：否则浏览器会用原生校验静默拦住提交，用户只看到按钮没反应。
export function PasswordDialog({ open, forced = false, onClose, notify, onDone }: { open: boolean; forced?: boolean; onClose: () => void; notify: (text: string) => void; onDone: () => void }) {
  const [currentPassword, setCurrentPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => { if (open) { setCurrentPassword(""); setNewPassword(""); setConfirmPassword(""); setError("") } }, [open])
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); if (saving) return; setError("")
    if (!forced && !currentPassword) { setError("请输入当前密码。"); return }
    if (newPassword.trim().length < 8) { setError("新密码至少需要 8 位字符，且不能只包含空格。"); return }
    if (newPassword.length > 200) { setError("新密码不能超过 200 位字符。"); return }
    if (newPassword === currentPassword) { setError("新密码不能与当前密码相同。"); return }
    if (newPassword !== confirmPassword) { setError("两次输入的新密码不一致。"); return }
    setSaving(true)
    try {
      await request("/api/auth/change-password", "POST", { ...(!forced ? { currentPassword } : {}), newPassword })
      notify("密码已更新，其他设备上的旧会话已退出。")
      onDone()
    } catch (e) { setError((e as Error).message) } finally { setSaving(false) }
  }
  const form = <form onSubmit={submit} noValidate className="space-y-4">
      {([["当前密码", currentPassword, setCurrentPassword, "current-password"], ["新密码", newPassword, setNewPassword, "new-password"], ["确认新密码", confirmPassword, setConfirmPassword, "new-password"]] as const).filter(([label]) => !forced || label !== "当前密码").map(([label, value, setter, autoComplete]) =>
        <label key={label} className="block text-sm">{label}<Input type="password" className="mt-2" autoComplete={autoComplete} maxLength={200} value={value} onChange={e => setter(e.target.value)} /></label>)}
      <p className="text-xs text-muted-foreground">新密码至少 8 位，不能只包含空格，也不能与当前密码相同。</p>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      <Button type="submit" disabled={saving}>{saving ? "保存中…" : "更新密码"}</Button>
    </form>
  if (forced) return <Dialog open={open}><DialogContent showCloseButton={false} className="max-h-[calc(100svh-2rem)] w-[calc(100%-2rem)] overflow-y-auto"><DialogHeader><DialogTitle>设置登录密码</DialogTitle><DialogDescription>首次登录需要设置自己的密码。上面填写新密码，下面再次确认；成功后无需重复设置。</DialogDescription></DialogHeader>{form}</DialogContent></Dialog>
  return <Modal open={open} title="修改密码" description="验证当前密码后，设置并确认新密码。" onClose={() => { if (!saving) onClose() }}>{form}</Modal>
}

export function AccountsPage({ user, notify, onUpdate }: Props & { onUpdate: () => void }) {
  const [users, setUsers] = useState<User[]>([])
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(true)
  const [saving, setSaving] = useState(false)
  const [dialog, setDialog] = useState<"create" | "password" | "logout" | "manage" | null>(null)
  const [selected, setSelected] = useState<User | null>(null)
  const [name, setName] = useState("")
  const [displayName, setDisplayName] = useState("")
  const [temporary, setTemporary] = useState("")
  const [dialogError, setDialogError] = useState("")
  const admin = user?.role === "superadmin"
  const load = useCallback(async () => { setBusy(true); setError(""); try { setUsers(textList<User>((await request<{ users: User[] }>(admin ? "/api/admin/users" : "/api/users/directory")).users, ["displayName", "username", "role", "status"])) } catch (e) { setError((e as Error).message) } finally { setBusy(false) } }, [admin])
  useEffect(() => { void load() }, [load])
  const open = (kind: typeof dialog, target?: User) => { setDialog(kind); setSelected(target || null); setName(""); setDisplayName(textOf(target?.displayName)); setTemporary(""); setDialogError("") }
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setSaving(true); setDialogError("")
    try {
      if (dialog === "create") { const result = await request<{ temporaryPassword: string }>("/api/admin/users", "POST", { username: name, displayName }); setTemporary(result.temporaryPassword); await load() }
      else if (dialog === "manage" && selected) { await request(`/api/admin/users/${encodeURIComponent(selected.id)}`, "PATCH", { displayName }); setDialog(null); await load(); onUpdate(); notify("账户资料已保存。") }
    } catch (e) { setDialogError((e as Error).message) } finally { setSaving(false) }
  }
  return <><Heading title="账户管理" description="查看当前身份、维护登录安全与团队账户。" action={admin ? <Button onClick={() => open("create")}><Plus className="size-4" />新增账户</Button> : undefined} />
    <Card className="mb-8"><CardContent className="flex flex-wrap items-center justify-between gap-6 pt-6"><div className="flex items-center gap-4"><ShieldCheck className="size-6 text-primary" /><div><h2 className="text-base font-medium">{textOf(user?.displayName)}</h2><p className="mt-1 text-sm text-muted-foreground">{textOf(user?.username)}，{admin ? "超级管理员" : "普通账户"}</p></div></div><div className="flex flex-wrap gap-3"><Button variant="outline" onClick={() => open("password")}><KeyRound className="size-4" />修改密码</Button><Button variant="ghost" onClick={() => open("logout")}><LogOut className="size-4" />退出登录</Button></div></CardContent></Card>
    <h2 className="mb-4 text-xl font-semibold">{admin ? "全部账户" : "账户目录"}</h2>
    {busy ? <Busy /> : error ? <ErrorPanel message={error} onRetry={() => void load()} /> : !users.length ? <Empty icon={<Users />} title="暂无账户" description="管理员可以添加账户。" /> : <Card><CardContent className="divide-y divide-border p-0">{users.map(item => <div key={item.id} className="flex flex-wrap items-center justify-between gap-4 px-5 py-5"><div className="min-w-0"><p className="text-sm font-medium">{textOf(item.displayName) || textOf(item.username)}</p><p className="mt-1 text-xs text-muted-foreground">{textOf(item.username)}，{item.role === "superadmin" ? "管理员" : "普通账户"}</p></div><div className="flex items-center gap-3"><Badge variant="secondary">{item.status === "disabled" ? "已停用" : "正常"}</Badge>{admin && <Button variant="outline" size="sm" onClick={() => open("manage", item)}>管理</Button>}</div></div>)}</CardContent></Card>}
      <PasswordDialog open={dialog === "password"} forced={Boolean(user?.mustChangePassword)} onClose={() => setDialog(null)} notify={notify} onDone={() => { setDialog(null); onUpdate() }} />
      <Modal open={Boolean(dialog) && dialog !== "password"} title={dialog === "create" ? "新增账户" : dialog === "logout" ? "退出登录" : "管理账户"} description={dialog === "logout" ? "退出前请确认创作内容已保存。" : dialog === "create" ? "新账户首次登录必须把临时密码改成至少 8 位的自己的密码。" : "账户权限由本机服务进行校验。"} onClose={() => { if (!saving) { setDialog(null); setTemporary("") } }}>
      {dialog === "logout" ? <Button disabled={saving} onClick={async () => { setSaving(true); try { await request("/api/auth/logout", "POST", {}); hostAction("logout") } catch (e) { setDialogError((e as Error).message) } finally { setSaving(false) } }}>确认退出</Button> :
      temporary ? <div className="space-y-3"><p className="text-sm">临时密码仅在本次操作中显示，请安全交给账户本人。</p><Input readOnly aria-label="临时密码" value={temporary} /><Button onClick={() => { setTemporary(""); setDialog(null) }}>已记录，关闭</Button></div> :
      <form onSubmit={submit} className="space-y-4">{dialog === "create" && <label className="block text-sm">登录名<Input required className="mt-2" value={name} onChange={e => setName(e.target.value)} /></label>}
        {(dialog === "create" || dialog === "manage") && <label className="block text-sm">显示名称<Input required className="mt-2" value={displayName} onChange={e => setDisplayName(e.target.value)} /></label>}
        {dialogError && <p className="text-sm text-destructive" role="alert">{dialogError}</p>}
        <div className="flex flex-wrap gap-3">{dialog === "manage" && selected && selected.id !== user?.id && <><Button variant="outline" disabled={saving} onClick={async () => { setSaving(true); try { const data = await request<{ temporaryPassword: string }>(`/api/admin/users/${encodeURIComponent(selected.id)}/reset-password`, "POST", {}); setTemporary(data.temporaryPassword) } catch (e) { setDialogError((e as Error).message) } finally { setSaving(false) } }}>重置登录密码</Button><Button variant="outline" disabled={saving} onClick={async () => { setSaving(true); try { await request(`/api/admin/users/${encodeURIComponent(selected.id)}`, "PATCH", { status: selected.status === "disabled" ? "active" : "disabled" }); setDialog(null); await load() } catch (e) { setDialogError((e as Error).message) } finally { setSaving(false) } }}>{selected.status === "disabled" ? "启用账户" : "停用账户"}</Button></>}<Button type="submit" disabled={saving}>{saving ? "保存中…" : dialog === "create" ? "创建账户" : "保存"}</Button></div>
      </form>}
      {dialog === "logout" && dialogError && <p role="alert" className="text-sm text-destructive">{dialogError}</p>}
    </Modal></>
}
