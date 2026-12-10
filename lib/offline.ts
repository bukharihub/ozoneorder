import { getSession, getSessionToken } from './session'

export type SyncStatus = 'online' | 'offline' | 'syncing' | 'conflict'

export interface QueueItem {
  id: string
  companyCode: string
  table: string
  operation: 'insert' | 'update' | 'delete'
  rowId?: string
  payload?: Record<string, any>
  baseUpdatedAt?: string | null
  queuedAt: string
  localId?: string
  status: 'pending' | 'syncing' | 'conflict' | 'failed' | 'done'
  error?: string
  conflictServerRow?: Record<string, any> | null
}

export interface SyncConflict {
  id: string
  companyCode: string
  table: string
  operation: string
  rowId?: string
  queuedAt: string
  message: string
  localPayload?: Record<string, any>
  serverRow?: Record<string, any> | null
  resolvedAt?: string
}

interface DbShape {
  cache: { key: string; companyCode: string; table: string; rows: any[]; updatedAt: string }
  queue: QueueItem
  conflicts: SyncConflict
  meta: { key: string; value: any }
}

const DB_NAME = 'ozone-erp-offline'
const DB_VERSION = 1

const isBrowser = () => typeof window !== 'undefined' && typeof indexedDB !== 'undefined'

const openDb = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    if (!isBrowser()) return reject(new Error('IndexedDB unavailable'))
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('cache')) {
        const store = db.createObjectStore('cache', { keyPath: 'key' })
        store.createIndex('companyCode', 'companyCode', { unique: false })
      }
      if (!db.objectStoreNames.contains('queue')) {
        const store = db.createObjectStore('queue', { keyPath: 'id' })
        store.createIndex('companyCode', 'companyCode', { unique: false })
        store.createIndex('status', 'status', { unique: false })
        store.createIndex('queuedAt', 'queuedAt', { unique: false })
      }
      if (!db.objectStoreNames.contains('conflicts')) {
        const store = db.createObjectStore('conflicts', { keyPath: 'id' })
        store.createIndex('companyCode', 'companyCode', { unique: false })
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error || new Error('Failed to open offline DB'))
  })

const txDone = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'))
  })

const reqValue = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'))
  })

const dbOp = async <T>(storeNames: string[], mode: IDBTransactionMode, fn: (stores: Record<string, IDBObjectStore>) => Promise<T> | T): Promise<T> => {
  const db = await openDb()
  try {
    const tx = db.transaction(storeNames, mode)
    const stores = Object.fromEntries(storeNames.map((name) => [name, tx.objectStore(name)]))
    const result = await fn(stores)
    await txDone(tx)
    return result
  } finally {
    db.close()
  }
}

export const cacheKey = (companyCode: string, table: string) => `${companyCode.toUpperCase()}::${table}`

export const readCache = async (companyCode: string, table: string): Promise<any[] | null> => {
  if (!isBrowser()) return null
  const key = cacheKey(companyCode, table)
  return dbOp(['cache'], 'readonly', async ({ cache }) => {
    const row = await reqValue(cache.get(key) as IDBRequest<DbShape['cache'] | undefined>)
    return Array.isArray(row?.rows) ? row.rows : null
  }).catch(() => null)
}

export const writeCache = async (companyCode: string, table: string, rows: any[]) => {
  if (!isBrowser()) return
  const key = cacheKey(companyCode, table)
  await dbOp(['cache'], 'readwrite', async ({ cache }) => {
    cache.put({ key, companyCode: companyCode.toUpperCase(), table, rows, updatedAt: new Date().toISOString() })
  }).catch(() => undefined)
}

export const upsertCachedRow = async (companyCode: string, table: string, row: any) => {
  const rows = (await readCache(companyCode, table)) || []
  const id = String(row?.id || '')
  const next = id ? rows.some((item) => String(item?.id) === id) ? rows.map((item) => String(item?.id) === id ? { ...item, ...row } : item) : [row, ...rows] : [row, ...rows]
  await writeCache(companyCode, table, next)
  return next
}

export const removeCachedRow = async (companyCode: string, table: string, rowId: string) => {
  const rows = (await readCache(companyCode, table)) || []
  const next = rows.filter((item) => String(item?.id) !== String(rowId))
  await writeCache(companyCode, table, next)
  return next
}

export const getQueue = async (companyCode?: string): Promise<QueueItem[]> => {
  if (!isBrowser()) return []
  return dbOp(['queue'], 'readonly', async ({ queue }) => {
    const all = await reqValue(queue.getAll() as IDBRequest<QueueItem[]>)
    return (all || [])
      .filter((item) => !companyCode || item.companyCode.toUpperCase() === companyCode.toUpperCase())
      .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.id.localeCompare(b.id))
  }).catch(() => [])
}

export const getPendingCount = async (companyCode?: string) => {
  const items = await getQueue(companyCode)
  return items.filter((item) => item.status === 'pending' || item.status === 'syncing' || item.status === 'failed').length
}

export const enqueue = async (item: Omit<QueueItem, 'id' | 'queuedAt' | 'status'>) => {
  const record: QueueItem = {
    ...item,
    id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
    queuedAt: new Date().toISOString(),
    status: 'pending',
  }
  await dbOp(['queue'], 'readwrite', async ({ queue }) => { queue.put(record) })
  notifySyncChange()
  return record
}

export const updateQueueItem = async (id: string, patch: Partial<QueueItem>) => {
  await dbOp(['queue'], 'readwrite', async ({ queue }) => {
    const current = await reqValue(queue.get(id) as IDBRequest<QueueItem | undefined>)
    if (!current) return
    queue.put({ ...current, ...patch })
  }).catch(() => undefined)
  notifySyncChange()
}

export const removeQueueItem = async (id: string) => {
  await dbOp(['queue'], 'readwrite', async ({ queue }) => { queue.delete(id) }).catch(() => undefined)
  notifySyncChange()
}

export const getConflicts = async (companyCode?: string): Promise<SyncConflict[]> => {
  if (!isBrowser()) return []
  return dbOp(['conflicts'], 'readonly', async ({ conflicts }) => {
    const all = await reqValue(conflicts.getAll() as IDBRequest<SyncConflict[]>)
    return (all || [])
      .filter((item) => !companyCode || item.companyCode.toUpperCase() === companyCode.toUpperCase())
      .sort((a, b) => b.queuedAt.localeCompare(a.queuedAt))
  }).catch(() => [])
}

export const addConflict = async (conflict: SyncConflict) => {
  await dbOp(['conflicts'], 'readwrite', async ({ conflicts }) => { conflicts.put(conflict) })
  notifySyncChange()
}

export const clearConflicts = async (companyCode?: string) => {
  const items = await getConflicts(companyCode)
  await dbOp(['conflicts'], 'readwrite', async ({ conflicts }) => {
    for (const item of items) conflicts.delete(item.id)
  }).catch(() => undefined)
  notifySyncChange()
}

export const getMeta = async <T = any>(key: string): Promise<T | null> => {
  if (!isBrowser()) return null
  return dbOp(['meta'], 'readonly', async ({ meta }) => {
    const row = await reqValue(meta.get(key) as IDBRequest<{ key: string; value: T } | undefined>)
    return (row?.value ?? null) as T | null
  }).catch(() => null)
}

export const setMeta = async (key: string, value: any) => {
  if (!isBrowser()) return
  await dbOp(['meta'], 'readwrite', async ({ meta }) => { meta.put({ key, value }) }).catch(() => undefined)
}

export const isOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false)

const listeners = new Set<() => void>()
export const subscribeSync = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) }
export const notifySyncChange = () => { listeners.forEach((fn) => fn()); if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('ozone-sync-change')) }

export const makeLocalId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `local_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`)

export const tempVoucherNo = (prefix: string) => {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(2, 12)
  const rand = Math.random().toString(36).toUpperCase().slice(2, 6)
  return `${prefix.replace(/\{YYYY\}|\{SEQ\}/g, '').replace(/-+$/, '')}-OFF-${stamp}-${rand}`
}

export const getSessionCompanyCode = () => getSession()?.company.company_code?.toUpperCase() || ''
export const getSessionTokenSafe = () => getSessionToken() || ''
