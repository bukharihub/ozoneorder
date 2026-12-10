'use client'

import React, { useEffect, useState } from 'react'
import { AlertTriangle, CloudOff, RefreshCw, Wifi } from 'lucide-react'
import { getConflicts, clearConflicts, isOnline, type SyncConflict } from '@/lib/offline'
import { processQueue, startSyncEngine, subscribeSyncState, getSyncState } from '@/lib/sync'
import { useApp } from './AppProvider'
import { Button, Card, Modal, Notice } from './Ui'

export function SyncStatusBar() {
  const { session } = useApp()
  const [state, setState] = useState(getSyncState())
  const [open, setOpen] = useState(false)
  const [conflicts, setConflicts] = useState<SyncConflict[]>([])

  useEffect(() => startSyncEngine(), [])
  useEffect(() => subscribeSyncState(setState), [])
  useEffect(() => {
    const load = () => {
      const code = session?.company.company_code
      void getConflicts(code).then(setConflicts)
    }
    load()
    window.addEventListener('ozone-sync-change', load)
    window.addEventListener('online', load)
    window.addEventListener('offline', load)
    return () => {
      window.removeEventListener('ozone-sync-change', load)
      window.removeEventListener('online', load)
      window.removeEventListener('offline', load)
    }
  }, [session?.company.company_code, open, state.pending, state.status])

  if (!session) return null

  const conflictCount = conflicts.length
  const offline = !isOnline() || state.status === 'offline'
  const syncing = state.status === 'syncing'
  const hasConflict = state.status === 'conflict' || conflictCount > 0

  const tone = hasConflict
    ? 'border-rose-400/40 bg-rose-500/10 text-rose-100'
    : offline
      ? 'border-amber-400/40 bg-amber-500/10 text-amber-100'
      : syncing
        ? 'border-cyan-400/40 bg-cyan-500/10 text-cyan-100'
        : 'border-emerald-400/40 bg-emerald-500/10 text-emerald-100'

  const Icon = hasConflict ? AlertTriangle : offline ? CloudOff : syncing ? RefreshCw : Wifi
  const label = hasConflict
    ? `Sync Conflict (${conflictCount})`
    : offline
      ? `Offline (Saved Locally${state.pending ? ` - ${state.pending} Pending` : ''})`
      : syncing
        ? `Syncing...${state.pending ? ` (${state.pending})` : ''}`
        : `Online (Synced${state.pending ? ` - ${state.pending} Pending` : ''})`

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-[11px] font-semibold ${tone}`}
        title="Open sync status and conflict log"
      >
        <Icon className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
        <span className="hidden sm:inline">{label}</span>
        <span className="sm:hidden">{hasConflict ? `Conflict ${conflictCount}` : offline ? `Offline ${state.pending}` : syncing ? 'Syncing' : 'Online'}</span>
      </button>

      {open && (
        <Modal title="Sync Status / Conflict Log" onClose={() => setOpen(false)} wide>
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold ${tone}`}><Icon className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />{label}</span>
              <Button variant="secondary" onClick={() => void processQueue()} disabled={syncing || !isOnline()}><RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} /> Sync now</Button>
              {conflicts.length > 0 && session.user.role !== 'CUSTOMER' && (
                <Button variant="secondary" onClick={() => { void clearConflicts(session.company.company_code).then(() => getConflicts(session.company.company_code).then(setConflicts)) }}>Clear conflict log</Button>
              )}
            </div>

            {state.lastError && <Notice type={hasConflict ? 'warn' : 'info'}>{state.lastError}</Notice>}
            <Notice type="info">
              Offline edits are saved locally and auto-synced in FIFO order when internet returns. If another location updated the same record first, the server version is kept and your offline edit is marked as a conflict (no overwrite).
            </Notice>

            <Card title={`Conflicts (${conflicts.length})`} subtitle="Rejected stale offline edits. Server data was kept.">
              {conflicts.length === 0 ? (
                <p className="text-xs text-slate-400">No conflicts.</p>
              ) : (
                <div className="space-y-2">
                  {conflicts.map((item) => (
                    <div key={item.id} className="rounded-lg border border-rose-400/25 bg-rose-500/5 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-semibold text-rose-100">{item.table.replace(`${session.company.company_code.toLowerCase()}_`, '')} / {item.operation} {item.rowId ? `(ID: ${item.rowId.slice(0, 8)}...)` : ''}</p>
                        <p className="text-rose-200/70">{new Date(item.queuedAt).toLocaleString()}</p>
                      </div>
                      <p className="mt-1 text-rose-100/90">{item.message}</p>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </Modal>
      )}
    </>
  )
}
