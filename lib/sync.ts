import { deleteRowDirect, insertRowDirect, updateCascadeRowDirect, updateRowDirect } from './api'
import {
  addConflict,
  getConflicts,
  getPendingCount,
  getQueue,
  getSessionCompanyCode,
  isOnline,
  notifySyncChange,
  removeCachedRow,
  removeQueueItem,
  updateQueueItem,
  upsertCachedRow,
  type QueueItem,
  type SyncConflict,
} from './offline'
import { supabase } from './supabase'

export type SyncStatus = 'online' | 'offline' | 'syncing' | 'conflict'

export interface SyncState {
  status: SyncStatus
  pending: number
  lastSyncAt: string | null
  lastError: string
}

const state: SyncState = { status: isOnline() ? 'online' : 'offline', pending: 0, lastSyncAt: null, lastError: '' }
const listeners = new Set<(s: SyncState) => void>()
let syncing = false

const emit = () => { listeners.forEach((fn) => fn({ ...state })) }
export const getSyncState = () => ({ ...state })
export const subscribeSyncState = (fn: (s: SyncState) => void) => { listeners.add(fn); fn({ ...state }); return () => { listeners.delete(fn) } }

const update = (patch: Partial<SyncState>) => { Object.assign(state, patch); emit() }

const conflictMessage =
  'Conflict Detected: This record was already updated by another user/location while you were offline. Your offline edit was not applied to prevent overwriting. Please contact your Administrator.'

export const refreshSyncState = async (): Promise<SyncState> => {
  const company = getSessionCompanyCode()
  const pending = company ? await getPendingCount(company) : 0
  const conflicts = company ? await getConflicts(company) : []
  let status: SyncStatus
  if (syncing) status = 'syncing'
  else if (!isOnline()) status = 'offline'
  else if (conflicts.length > 0 && pending === 0) status = 'conflict'
  else status = 'online'
  update({ pending, status })
  return { ...state }
}

const fetchServerRow = async (table: string, id: string) => {
  const { data, error } = await supabase.from(table).select('*').eq('id', id).maybeSingle()
  if (error) throw error
  return (data as Record<string, any> | null) || null
}

const applyUpdate = async (item: QueueItem) => {
  if (!item.rowId) throw new Error('Missing row id for queued update')
  const server = await fetchServerRow(item.table, item.rowId)
  if (!server) throw new Error('Record no longer exists on server')
  const base = item.baseUpdatedAt ? Date.parse(item.baseUpdatedAt) : NaN
  const current = server.updated_at ? Date.parse(String(server.updated_at)) : NaN
  if (Number.isFinite(base) && Number.isFinite(current) && current > base) {
    const conflict: SyncConflict = {
      id: item.id,
      companyCode: item.companyCode,
      table: item.table,
      operation: item.operation,
      rowId: item.rowId,
      queuedAt: item.queuedAt,
      message: conflictMessage,
      localPayload: item.payload,
      serverRow: server,
    }
    await addConflict(conflict)
    await updateQueueItem(item.id, { status: 'conflict', error: conflictMessage, conflictServerRow: server })
    await upsertCachedRow(item.companyCode, item.table, server)
    update({ status: 'conflict', lastError: conflictMessage })
    return { conflicted: true as const }
  }

  const patch = { ...(item.payload || {}) }
  delete (patch as any).id
  delete (patch as any).created_at
  delete (patch as any).updated_at

  const saved: any = item.table.endsWith('_master_ledger')
    ? await updateCascadeRowDirect(item.table, item.rowId, patch)
    : await updateRowDirect(item.table, item.rowId, patch)

  await upsertCachedRow(item.companyCode, item.table, saved || { ...server, ...patch, id: item.rowId })
  await removeQueueItem(item.id)
  return { conflicted: false as const }
}

const applyInsert = async (item: QueueItem) => {
  const payload = { ...(item.payload || {}) }
  const localId = item.localId || (payload.id as string | undefined)
  if (localId) delete (payload as any).id
  delete (payload as any).updated_at
  const saved: any = await insertRowDirect(item.table, payload)
  if (localId) await removeCachedRow(item.companyCode, item.table, localId)
  if (saved && typeof saved === 'object') await upsertCachedRow(item.companyCode, item.table, saved)
  await removeQueueItem(item.id)
}

const applyDelete = async (item: QueueItem) => {
  if (!item.rowId) throw new Error('Missing row id for queued delete')
  await deleteRowDirect(item.table, item.rowId)
  await removeCachedRow(item.companyCode, item.table, item.rowId)
  await removeQueueItem(item.id)
}

export const processQueue = async () => {
  const company = getSessionCompanyCode()
  if (!company || syncing) return
  if (!isOnline()) { await refreshSyncState(); return }
  syncing = true
  update({ status: 'syncing', lastError: '' })
  let processedAny = false
  try {
    const queue = (await getQueue(company)).filter((item) => item.status === 'pending' || item.status === 'failed')
    for (const item of queue) {
      await updateQueueItem(item.id, { status: 'syncing', error: '' })
      try {
        if (item.operation === 'insert') await applyInsert(item)
        else if (item.operation === 'update') await applyUpdate(item)
        else if (item.operation === 'delete') await applyDelete(item)
        processedAny = true
      } catch (error: any) {
        const message = error instanceof Error ? error.message : String(error || 'Sync failed')
        if (!isOnline() || /unable to connect|fetch|network|load failed|offline/i.test(message)) {
          await updateQueueItem(item.id, { status: 'pending', error: message })
          update({ lastError: 'Connection lost while syncing. Pending changes will retry automatically.' })
          break
        }
        await addConflict({
          id: item.id,
          companyCode: item.companyCode,
          table: item.table,
          operation: item.operation,
          rowId: item.rowId,
          queuedAt: item.queuedAt,
          message: `Sync failed: ${message}. Your offline entry was not applied. Please contact your Administrator.`,
          localPayload: item.payload,
          serverRow: null,
        })
        await updateQueueItem(item.id, { status: 'conflict', error: message })
        update({ status: 'conflict', lastError: message })
      }
    }
  } finally {
    syncing = false
    state.lastSyncAt = new Date().toISOString()
    await refreshSyncState()
    if (processedAny && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ozone-sync-complete'))
    }
  }
}

let started = false
let timer: ReturnType<typeof setInterval> | null = null

export const startSyncEngine = () => {
  if (started || typeof window === 'undefined') return
  started = true
  window.addEventListener('online', () => { update({ status: 'online' }); void processQueue() })
  window.addEventListener('offline', () => update({ status: 'offline' }))
  window.addEventListener('ozone-sync-change', () => { void refreshSyncState() })
  void refreshSyncState().then(() => { if (isOnline()) void processQueue() })
  timer = setInterval(() => {
    if (isOnline()) void processQueue()
    else void refreshSyncState()
  }, 15000)
}

export const stopSyncEngine = () => {
  if (timer) clearInterval(timer)
  timer = null
  started = false
}

export const notifyQueueChanged = () => notifySyncChange()
