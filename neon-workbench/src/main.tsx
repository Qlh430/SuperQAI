import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import ScriptProduction from './pages/script-production.tsx'
import { PageBoundary } from './components/page-boundary.tsx'

if (parent !== window && document.referrer && new URL(document.referrer).origin === location.origin && parent.BenDoAccountId) {
  window.BenDoAccountId = parent.BenDoAccountId
  window.fetch = parent.fetch.bind(parent)
}

;(function installWorkbenchClientErrorReporter() {
  const w = window as Window & { __bendoClientLogInstalled?: boolean }
  if (w.__bendoClientLogInstalled) return
  w.__bendoClientLogInstalled = true
  const seen = new Map<string, { event: Record<string, unknown>; expiresAt: number }>()
  let timer = 0
  const flush = () => {
    timer = 0
    if (!seen.size) return
    const events = [...seen.values()].map(item => item.event)
    seen.clear()
    const body = JSON.stringify({ events })
    try {
      if (typeof navigator.sendBeacon === "function") {
        const ok = navigator.sendBeacon("/api/system/client-log", new Blob([body], { type: "application/json" }))
        if (ok) return
      }
      void fetch("/api/system/client-log", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true, credentials: "same-origin" }).catch(() => {})
    } catch {}
  }
  const enqueue = (kind: string, message: string, stack = "", source = "", lineno = 0, colno = 0) => {
    const cleanMsg = String(message || "").trim().slice(0, 500)
    if (!cleanMsg) return
    const key = `${kind}|${cleanMsg}|${source}|${lineno}`
    const now = Date.now()
    const existing = seen.get(key)
    if (existing && existing.expiresAt > now) {
      existing.event.count = Number(existing.event.count || 1) + 1
      existing.event.at = new Date(now).toISOString()
    } else {
      seen.set(key, {
        expiresAt: now + 10_000,
        event: { at: new Date(now).toISOString(), kind, message: cleanMsg, stack: String(stack || "").slice(0, 1200), source: String(source || "").slice(0, 200), lineno, colno, route: location.hash || location.pathname, count: 1 },
      })
    }
    if (!timer) timer = window.setTimeout(flush, 1500)
  }
  window.addEventListener("error", (event) => {
    enqueue("error", event.message || String(event.error || "Unknown error"), event.error?.stack || "", event.filename || "", event.lineno || 0, event.colno || 0)
  })
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason as Error | undefined
    enqueue("unhandledrejection", reason?.message || String(reason || "Unhandled rejection"), reason?.stack || "")
  })
})()

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Neon workbench root is missing.')
createRoot(rootElement).render(
  <StrictMode>
    <PageBoundary fullScreen onRetry={() => location.reload()}>
      {new URLSearchParams(location.search).get('workspace') === 'script' ? <ScriptProduction /> : <App />}
    </PageBoundary>
  </StrictMode>,
)
