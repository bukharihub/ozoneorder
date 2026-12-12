import { supabaseAnonKey, supabaseUrl } from './supabase'

/**
 * Strict online verification.
 *
 * `navigator.onLine` only reports whether the device has a network interface.
 * It is still true on dead Wi-Fi, captive portals and ISP outages, which is why
 * the sync engine must never trust it alone. This module adds a short Supabase
 * REST ping and caches the result briefly so frequent callers stay fast.
 */

const PING_TIMEOUT_MS = 4000
const ONLINE_TTL_MS = 10000
const OFFLINE_TTL_MS = 4000

let lastCheck = { at: 0, online: false }
let inflight: Promise<boolean> | null = null

/** Device-level connectivity only. Prefer `verifySupabaseOnline()` for sync. */
export const hasNavigatorConnection = () =>
  typeof navigator === 'undefined' ? true : navigator.onLine !== false

const isCaptivePortalResponse = (response: Response) => {
  const type = (response.headers.get('content-type') || '').toLowerCase()
  return type.includes('text/html')
}

const pingSupabase = async (): Promise<boolean> => {
  if (!supabaseUrl || !supabaseAnonKey) return false
  if (!hasNavigatorConnection()) return false
  if (typeof fetch !== 'function') return true

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS)
  try {
    const endpoint = `${supabaseUrl}/rest/v1/?apikey=${encodeURIComponent(supabaseAnonKey)}`
    const response = await fetch(endpoint, {
      method: 'HEAD',
      mode: 'cors',
      cache: 'no-store',
      signal: controller.signal,
      headers: { apikey: supabaseAnonKey },
    })
    // 5xx means the project itself is unreachable; keep queued items parked.
    if (response.status >= 500) return false
    // A captive portal usually answers with an HTML login page, sometimes 200.
    if (isCaptivePortalResponse(response)) return false
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Returns true only when the device has a connection AND Supabase answers a
 * lightweight health check. Never throws.
 *
 * @param force bypass the short-lived cache (used on `online` events / manual sync)
 */
export const verifySupabaseOnline = async (force = false): Promise<boolean> => {
  if (!hasNavigatorConnection()) {
    lastCheck = { at: Date.now(), online: false }
    return false
  }

  const ttl = lastCheck.online ? ONLINE_TTL_MS : OFFLINE_TTL_MS
  if (!force && lastCheck.at > 0 && Date.now() - lastCheck.at < ttl) return lastCheck.online
  if (inflight) return inflight

  const run = pingSupabase()
  inflight = run
  try {
    const online = await run
    lastCheck = { at: Date.now(), online }
    return online
  } finally {
    if (inflight === run) inflight = null
  }
}

/** Record a confirmed-reachable state (called after a successful Supabase request). */
export const reportSupabaseReachable = () => {
  lastCheck = { at: Date.now(), online: true }
}

/** Record a confirmed network failure so the next sync check pauses immediately. */
export const reportSupabaseUnreachable = () => {
  lastCheck = { at: Date.now(), online: false }
}
