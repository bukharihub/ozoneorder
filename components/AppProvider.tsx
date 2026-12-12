'use client'

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { authenticate, companyTables, listRows, signOut } from '@/lib/api'
import {
  broadcastStockUpdated,
  loadLiveProducts,
  loadLiveStockSnapshot,
  persistClosingBalances,
  reconcileServerClosing,
  STOCK_REFRESH_STORAGE_KEY,
  STOCK_UPDATED_EVENT,
} from '@/lib/liveStock'
import { clearSession, getSession, saveSession } from '@/lib/session'
import { startSyncEngine } from '@/lib/sync'
import type { AppPage, PipelineSeed, Session, SessionCompany } from '@/lib/types'

export interface RefreshStockOptions {
  force?: boolean
  broadcast?: boolean
  persist?: boolean
}

interface AppContextValue {
  session: Session | null
  ready: boolean
  tables: ReturnType<typeof companyTables> | null
  page: AppPage
  pipelineSeed: PipelineSeed | null
  login: (companyCode: string, username: string, password: string) => Promise<void>
  logout: () => Promise<void>
  switchCompany: (companyCode: string) => Promise<void>
  navigate: (page: AppPage, seed?: PipelineSeed) => void
  clearPipelineSeed: () => void
  updateCompany: (patch: Partial<SessionCompany>) => void
  showPrint: (content: React.ReactNode) => void
  bump: () => void
  version: number
  /** Live Company-wide Closing Balance per product id (FG Stock formula). */
  stockBalances: Record<string, number>
  stockUpdatedAt: string | null
  stockRefreshing: boolean
  refreshStock: (options?: RefreshStockOptions) => Promise<Record<string, number>>
}

const AppContext = createContext<AppContextValue | null>(null)

export const useApp = () => {
  const value = useContext(AppContext)
  if (!value) throw new Error('AppProvider is missing')
  return value
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [ready, setReady] = useState(false)
  const [printContent, setPrintContent] = useState<React.ReactNode>(null)
  const [version, setVersion] = useState(0)
  const [page, setPage] = useState<AppPage>('dashboard')
  const [pipelineSeed, setPipelineSeed] = useState<PipelineSeed | null>(null)
  const [stockBalances, setStockBalances] = useState<Record<string, number>>({})
  const [stockUpdatedAt, setStockUpdatedAt] = useState<string | null>(null)
  const [stockRefreshing, setStockRefreshing] = useState(false)
  const stockRequestRef = useRef(0)

  useEffect(() => {
    setSession(getSession())
    setReady(true)
    const handler = () => setPrintContent(null)
    window.addEventListener('afterprint', handler)
    return () => window.removeEventListener('afterprint', handler)
  }, [])

  useEffect(() => {
    if (!session) return
    startSyncEngine()
  }, [session?.company.company_code])

  /**
   * Reload the live FG stock balances for the active company. The server RPC
   * aggregates every posted GDN regardless of RLS, so Customer / Distributor,
   * Admin and Super Admin all see the same Closing Balance as the FG sheet.
   */
  const refreshStock = useCallback(async (options: RefreshStockOptions = {}): Promise<Record<string, number>> => {
    const current = getSession()
    if (!current) return {}
    const tables = companyTables(current.company.company_code)
    const requestId = stockRequestRef.current + 1
    stockRequestRef.current = requestId
    setStockRefreshing(true)
    try {
      const products = await loadLiveProducts(tables.products)
      const snapshot = await loadLiveStockSnapshot({
        productsTable: tables.products,
        products,
        preferServer: true,
        forceOnlineCheck: options.force,
      })
      // Ignore an older response that finished after a newer request.
      if (requestId !== stockRequestRef.current) return snapshot.balances
      setStockBalances(snapshot.balances)
      setStockUpdatedAt(snapshot.updatedAt)
      if (options.persist) {
        await persistClosingBalances(current.company.company_code, tables.products, products, snapshot.balances)
      }
      if (options.broadcast) broadcastStockUpdated()
      return snapshot.balances
    } catch {
      return {}
    } finally {
      if (requestId === stockRequestRef.current) setStockRefreshing(false)
    }
  }, [])

  // Live stock heartbeat + cross-tab / cross-login propagation.
  useEffect(() => {
    if (!session) {
      setStockBalances({})
      setStockUpdatedAt(null)
      return
    }

    void refreshStock({ force: true, persist: true })

    const timer = window.setInterval(() => {
      void refreshStock({ force: true })
    }, 20000)

    const onFocus = () => { void refreshStock({ force: true }) }
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshStock({ force: true })
    }
    const onSyncComplete = () => {
      // Queued GDNs may have just reached Supabase; reconcile the persisted
      // Closing balances before reading them back so offline work is reflected.
      void (async () => {
        await reconcileServerClosing(getSession()?.company.company_code || '')
        await refreshStock({ force: true, persist: true })
      })()
    }
    const onStockEvent = () => { void refreshStock({ force: true }) }
    const onStorage = (event: StorageEvent) => {
      if (event.key === STOCK_REFRESH_STORAGE_KEY) void refreshStock({ force: true })
    }

    window.addEventListener('focus', onFocus)
    window.addEventListener('ozone-sync-complete', onSyncComplete)
    window.addEventListener(STOCK_UPDATED_EVENT, onStockEvent)
    window.addEventListener('storage', onStorage)
    document.addEventListener('visibilitychange', onVisible)

    let channel: BroadcastChannel | null = null
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('ozone-erp-stock')
        channel.onmessage = () => { void refreshStock({ force: true }) }
      } catch {
        channel = null
      }
    }

    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('ozone-sync-complete', onSyncComplete)
      window.removeEventListener(STOCK_UPDATED_EVENT, onStockEvent)
      window.removeEventListener('storage', onStorage)
      document.removeEventListener('visibilitychange', onVisible)
      if (channel) channel.close()
    }
  }, [session?.company.company_code, refreshStock])

  const login = useCallback(async (companyCode: string, username: string, password: string) => {
    const next = await authenticate(companyCode, username, password)
    setSession(next)
    setPage('dashboard')
    setPipelineSeed(null)
    setVersion((value) => value + 1)
  }, [])

  const logout = useCallback(async () => {
    try {
      await signOut()
    } finally {
      clearSession()
      setSession(null)
      setPage('dashboard')
      setPipelineSeed(null)
    }
  }, [])

  const switchCompany = useCallback(async (companyCode: string) => {
    const current = getSession()
    if (!current) throw new Error('Session expired')
    if (current.user.role !== 'SUPER_ADMIN') throw new Error('Only SUPER_ADMIN can switch companies')
    const code = companyCode.trim().toUpperCase()
    if (!code) throw new Error('Enter a company code')
    if (code === current.company.company_code.toUpperCase()) return
    const rows = await listRows<SessionCompany>('sys_companies', { filters: { company_code: code }, limit: 1 })
    const company = rows[0]
    if (!company) throw new Error('Company not found')
    const next: Session = {
      ...current,
      user: { ...current.user, company_code: company.company_code },
      company,
    }
    saveSession(next)
    setSession(next)
    setPage('dashboard')
    setPipelineSeed(null)
    setVersion((value) => value + 1)
  }, [])

  const showPrint = useCallback((content: React.ReactNode) => {
    setPrintContent(content)
    window.setTimeout(() => window.print(), 80)
  }, [])

  const navigate = useCallback((next: AppPage, seed?: PipelineSeed) => {
    setPage(next)
    setPipelineSeed(seed || null)
  }, [])

  const clearPipelineSeed = useCallback(() => setPipelineSeed(null), [])

  const updateCompany = useCallback((patch: Partial<SessionCompany>) => {
    setSession((current) => {
      if (!current) return current
      const next = { ...current, company: { ...current.company, ...patch } }
      saveSession(next)
      return next
    })
  }, [])

  const bump = useCallback(() => setVersion((value) => value + 1), [])

  const value = useMemo<AppContextValue>(
    () => ({
      session,
      ready,
      tables: session ? companyTables(session.company.company_code) : null,
      page,
      pipelineSeed,
      login,
      logout,
      switchCompany,
      navigate,
      clearPipelineSeed,
      updateCompany,
      showPrint,
      bump,
      version,
      stockBalances,
      stockUpdatedAt,
      stockRefreshing,
      refreshStock,
    }),
    [session, ready, page, pipelineSeed, login, logout, switchCompany, navigate, clearPipelineSeed, updateCompany, showPrint, bump, version, stockBalances, stockUpdatedAt, stockRefreshing, refreshStock],
  )

  return (
    <AppContext.Provider value={value}>
      {children}
      <div className="print-root">{printContent}</div>
    </AppContext.Provider>
  )
}
