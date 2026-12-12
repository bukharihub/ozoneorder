import type { BusinessMode } from './businessModes'
import { normalizeLinkedCustomerIds } from './linkedCustomers'
import { hasPermission } from './permissions'
import { supabase } from './supabase'
import {
  reportSupabaseReachable,
  reportSupabaseUnreachable,
  verifySupabaseOnline,
} from './connectivity'
import { clearSession, getSession, saveSession } from './session'
import type { Session } from './types'
import {
  enqueue,
  makeLocalId,
  readCache,
  removeCachedRow,
  tempVoucherNo,
  upsertCachedRow,
  writeCache,
} from './offline'

type Row = Record<string, any>

const unwrap = async <T>(query: PromiseLike<any>): Promise<T> => {
  const response = await query
  if (response?.error) {
    const detail = [response.error.message, response.error.details, response.error.hint].filter(Boolean).join(' - ')
    throw new Error(detail || 'Database request failed')
  }
  return response?.data as T
}

const currentCompanyCode = () => getSession()?.company.company_code || ''

const isNetworkFailure = (error: unknown) => {
  const message = (error instanceof Error ? error.message : String(error || '')).toLowerCase()
  return (
    error instanceof TypeError ||
    message.includes('unable to connect') ||
    message.includes('failed to fetch') ||
    message.includes('network') ||
    message.includes('load failed') ||
    message.includes('offline') ||
    message.includes('fetch failed')
  )
}

const isCacheable = (table: string) => {
  const code = currentCompanyCode()
  return Boolean(code) && !table.startsWith('sys_')
}

const applyLocalOptions = <T>(rows: T[], options: ListOptions): T[] => {
  let out = rows
  const entries = Object.entries(options.filters || {}).filter(([, value]) => value !== undefined && value !== null && value !== '')
  if (entries.length) {
    out = out.filter((row: any) => entries.every(([column, value]) => String(row?.[column]) === String(value)))
  }
  if (options.order) {
    const column = options.order
    const direction = options.ascending === false ? -1 : 1
    out = [...out].sort((a: any, b: any) => {
      const left = a?.[column]
      const right = b?.[column]
      if (left == null && right == null) return 0
      if (left == null) return -1 * direction
      if (right == null) return 1 * direction
      if (left < right) return -1 * direction
      if (left > right) return 1 * direction
      return 0
    })
  }
  if (options.limit) out = out.slice(0, options.limit)
  return out
}

const OFFLINE_RPC_MESSAGE = 'Offline: active internet connection is required for this action. It will retry automatically once connectivity is confirmed.'

/** Never fire an RPC while the device is offline or Supabase is unreachable. */
const assertRemoteReachable = async () => {
  if (!(await verifySupabaseOnline())) throw new Error(OFFLINE_RPC_MESSAGE)
}

export const callRpc = async <T = any>(name: string, args: Row = {}): Promise<T> => {
  await assertRemoteReachable()
  const data = await unwrap<any>(supabase.rpc(name, args))
  return (Array.isArray(data) ? data[0] : data) as T
}

export const callRpcRows = async <T = any>(name: string, args: Row = {}): Promise<T[]> => {
  await assertRemoteReachable()
  const data = await unwrap<any>(supabase.rpc(name, args))
  return (Array.isArray(data) ? data : []) as T[]
}

export interface ListOptions {
  select?: string
  order?: string
  ascending?: boolean
  filters?: Row
  limit?: number
}

const listRowsDirect = <T = Row>(table: string, options: ListOptions = {}): Promise<T[]> => {
  let query: any = supabase.from(table).select(options.select || '*')
  Object.entries(options.filters || {}).forEach(([column, value]) => {
    if (value !== undefined && value !== null && value !== '') query = query.eq(column, value)
  })
  if (options.order) query = query.order(options.order, { ascending: options.ascending !== false })
  if (options.limit) query = query.limit(options.limit)
  return unwrap<T[]>(query)
}

export const listRows = async <T = Row>(table: string, options: ListOptions = {}): Promise<T[]> => {
  const code = currentCompanyCode()
  const cacheable = isCacheable(table)
  // Never fire a remote read on a dead/captive connection; serve the offline
  // cache instead so the whole app keeps working without network errors.
  if (!(await verifySupabaseOnline())) {
    if (cacheable) {
      const cached = await readCache(code, table)
      if (cached) return applyLocalOptions(cached as T[], options)
    }
    throw new Error('Offline: no cached data is available for this module yet. Reconnect to sync.')
  }
  try {
    const rows = await listRowsDirect<T>(table, options)
    reportSupabaseReachable()
    if (cacheable && !options.filters && !options.limit) await writeCache(code, table, rows as any[])
    return rows
  } catch (error) {
    if (isNetworkFailure(error)) reportSupabaseUnreachable()
    if (cacheable) {
      const cached = await readCache(code, table)
      if (cached) return applyLocalOptions(cached as T[], options)
    }
    throw error
  }
}

export const listAllRows = async <T = Row>(table: string, options: ListOptions = {}, pageSize = 1000): Promise<T[]> => {
  const rows: T[] = []
  let start = 0
  if (!(await verifySupabaseOnline())) {
    const cached = await readCache(currentCompanyCode(), table)
    if (cached) return applyLocalOptions(cached as T[], options)
    throw new Error('Offline: no cached data is available for this module yet. Reconnect to sync.')
  }
  try {
    while (true) {
      let query: any = supabase.from(table).select(options.select || '*')
      Object.entries(options.filters || {}).forEach(([column, value]) => {
        if (value !== undefined && value !== null && value !== '') query = query.eq(column, value)
      })
      if (options.order) query = query.order(options.order, { ascending: options.ascending !== false })
      const chunk = await unwrap<T[]>(query.range(start, start + pageSize - 1))
      rows.push(...chunk)
      if (chunk.length < pageSize) break
      start += pageSize
    }
    reportSupabaseReachable()
    if (isCacheable(table) && !options.filters) await writeCache(currentCompanyCode(), table, rows as any[])
    return rows
  } catch (error) {
    if (isNetworkFailure(error)) reportSupabaseUnreachable()
    if (isCacheable(table)) {
      const cached = await readCache(currentCompanyCode(), table)
      if (cached) return applyLocalOptions(cached as T[], options)
    }
    throw error
  }
}

const assertCompanyProfileWrite = (table: string, operation: string) => {
  if (table !== 'sys_companies') return
  if (getSession()?.user.role !== 'SUPER_ADMIN') {
    throw new Error(`Only SUPER_ADMIN can ${operation} company profile data`)
  }
}

const assertCustomerWrite = (table: string, operation: string, row?: Row) => {
  const session = getSession()
  if (session?.user.role !== 'CUSTOMER') return
  if (operation !== 'insert') {
    throw new Error(`CUSTOMER accounts cannot ${operation} ${table}`)
  }
  if (!table.endsWith('_master_ledger')) {
    throw new Error('CUSTOMER accounts can only submit sales orders')
  }
  if (String(row?.voucher_type || '') !== 'SALES_ORDER') {
    throw new Error('CUSTOMER accounts can only submit sales orders')
  }
  if (!hasPermission(session.user.role, session.user.permissions, 'sales_order', 'create')) {
    throw new Error('Permission denied: create sales_order')
  }
  const allowed = normalizeLinkedCustomerIds(session.user)
  if (!allowed.includes(String(row?.customer_id || ''))) {
    throw new Error('Your login is not linked to this customer')
  }
}

const insertRowDirect = async <T = Row>(table: string, row: Row): Promise<T> => {
  assertCompanyProfileWrite(table, 'insert')
  assertCustomerWrite(table, 'insert', row)
  if (table.endsWith('_master_ledger')) {
    const session = getSession()
    if (!session) throw new Error('Session expired')
    return callRpc<T>('insert_master_ledger', {
      p_company_code: session.company.company_code,
      p_voucher: row,
    })
  }
  return unwrap<T>(supabase.from(table).insert([row]).select().single())
}

const updateRowDirect = <T = Row>(table: string, id: string, patch: Row): Promise<T> => {
  assertCompanyProfileWrite(table, 'update')
  assertCustomerWrite(table, 'update', patch)
  return unwrap<T>(supabase.from(table).update(patch).eq('id', id).select().single())
}

const missingCascadeRpc = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error || '')
  return /could not find the function|pgrst202|schema cache/i.test(message)
}

const updateCascadeRowDirect = async <T = Row>(table: string, id: string, patch: Row): Promise<T> => {
  assertCompanyProfileWrite(table, 'update')
  assertCustomerWrite(table, 'update', patch)
  const session = getSession()
  if (!session) throw new Error('Session expired')
  try {
    return await callRpc<T>('update_master_ledger', {
      p_company_code: session.company.company_code,
      p_row_id: id,
      p_patch: patch,
    })
  } catch (error) {
    if (!missingCascadeRpc(error)) throw error
    return updateRowDirect<T>(table, id, patch)
  }
}

const deleteRowDirect = (table: string, id: string): Promise<void> => {
  assertCompanyProfileWrite(table, 'delete')
  assertCustomerWrite(table, 'delete')
  return unwrap<void>(supabase.from(table).delete().eq('id', id))
}

export { insertRowDirect, updateRowDirect, updateCascadeRowDirect, deleteRowDirect }

const queueInsert = async <T = Row>(table: string, row: Row): Promise<T> => {
  const code = currentCompanyCode()
  const localId = makeLocalId()
  const now = new Date().toISOString()
  const localRow = { ...row, id: localId, created_at: row.created_at || now, updated_at: now }
  await upsertCachedRow(code, table, localRow)
  await enqueue({ companyCode: code, table, operation: 'insert', rowId: localId, localId, payload: { ...row } })
  return localRow as unknown as T
}

const queueUpdate = async <T = Row>(table: string, id: string, patch: Row): Promise<T> => {
  const code = currentCompanyCode()
  const cached = await readCache(code, table)
  const current = cached?.find((item: any) => String(item?.id) === String(id)) || null
  const baseUpdatedAt = current?.updated_at || null
  const now = new Date().toISOString()
  const localRow = { ...(current || {}), ...patch, id, updated_at: now }
  await upsertCachedRow(code, table, localRow)
  await enqueue({
    companyCode: code,
    table,
    operation: 'update',
    rowId: id,
    baseUpdatedAt,
    payload: { ...patch },
  })
  return localRow as unknown as T
}

export const insertRow = async <T = Row>(table: string, row: Row): Promise<T> => {
  const outcome = await insertRowTracked<T>(table, row)
  return outcome.row
}

export interface WriteOutcome<T> {
  row: T
  /** True when the write could not reach Supabase and was stored in the offline queue. */
  queued: boolean
}

export const insertRowTracked = async <T = Row>(table: string, row: Row): Promise<WriteOutcome<T>> => {
  const queue = async (): Promise<WriteOutcome<T>> => ({ row: await queueInsert<T>(table, row), queued: true })
  if (!(await verifySupabaseOnline())) return queue()
  try {
    const saved = await insertRowDirect<T>(table, row)
    reportSupabaseReachable()
    if (isCacheable(table) && saved && typeof saved === 'object') {
      await upsertCachedRow(currentCompanyCode(), table, saved)
    }
    return { row: saved, queued: false }
  } catch (error) {
    if (isNetworkFailure(error)) { reportSupabaseUnreachable(); return queue() }
    throw error
  }
}

export const updateRow = async <T = Row>(table: string, id: string, patch: Row): Promise<T> => {
  const outcome = await updateRowTracked<T>(table, id, patch)
  return outcome.row
}

export const updateRowTracked = async <T = Row>(table: string, id: string, patch: Row): Promise<WriteOutcome<T>> => {
  const queue = async (): Promise<WriteOutcome<T>> => ({ row: await queueUpdate<T>(table, id, patch), queued: true })
  if (!(await verifySupabaseOnline())) return queue()
  try {
    const saved = await updateRowDirect<T>(table, id, patch)
    reportSupabaseReachable()
    if (isCacheable(table) && saved && typeof saved === 'object') {
      await upsertCachedRow(currentCompanyCode(), table, saved)
    }
    return { row: saved, queued: false }
  } catch (error) {
    if (isNetworkFailure(error)) { reportSupabaseUnreachable(); return queue() }
    throw error
  }
}

export const updateCascadeRow = async <T = Row>(table: string, id: string, patch: Row): Promise<T> => {
  const outcome = await updateCascadeRowTracked<T>(table, id, patch)
  return outcome.row
}

export const updateCascadeRowTracked = async <T = Row>(table: string, id: string, patch: Row): Promise<WriteOutcome<T>> => {
  const queue = async (): Promise<WriteOutcome<T>> => ({ row: await queueUpdate<T>(table, id, patch), queued: true })
  if (!(await verifySupabaseOnline())) return queue()
  try {
    const saved = await updateCascadeRowDirect<T>(table, id, patch)
    reportSupabaseReachable()
    if (isCacheable(table) && saved && typeof saved === 'object') {
      await upsertCachedRow(currentCompanyCode(), table, saved)
    }
    return { row: saved, queued: false }
  } catch (error) {
    if (isNetworkFailure(error)) { reportSupabaseUnreachable(); return queue() }
    throw error
  }
}

export const deleteRow = async (table: string, id: string): Promise<void> => {
  await deleteRowTracked(table, id)
}

export const deleteRowTracked = async (table: string, id: string): Promise<{ queued: boolean }> => {
  const runLocal = async () => {
    const code = currentCompanyCode()
    if (isCacheable(table)) await removeCachedRow(code, table, id)
    await enqueue({ companyCode: code, table, operation: 'delete', rowId: id })
    return { queued: true }
  }
  if (!(await verifySupabaseOnline())) return runLocal()
  try {
    await deleteRowDirect(table, id)
    reportSupabaseReachable()
    if (isCacheable(table)) await removeCachedRow(currentCompanyCode(), table, id)
    return { queued: false }
  } catch (error) {
    if (isNetworkFailure(error)) { reportSupabaseUnreachable(); return runLocal() }
    throw error
  }
}

export const companyTables = (companyCode: string) => {
  const prefix = companyCode.toLowerCase().replace(/[^a-z0-9_]/g, '_')
  return {
    products: `${prefix}_products`,
    customers: `${prefix}_customers`,
    ledger: `${prefix}_master_ledger`,
  }
}

export const checkCompany = (companyCode: string) =>
  callRpc<{ exists: boolean; locked: boolean; company_name: string; message: string; logo_url?: string; is_demo_mode?: boolean; demo_started_at?: string | null; demo_days?: number | null; business_mode?: string | null; owner_contact_info?: string; demo_expired?: boolean }>('check_company', {
    p_company_code: companyCode,
  })

export const authenticate = async (
  companyCode: string,
  username: string,
  password: string,
): Promise<Session> => {
  const session = await callRpc<Session>('app_authenticate', {
    p_company_code: companyCode.trim().toUpperCase(),
    p_username: username.trim(),
    p_password: password,
  })
  if (!session?.token || !session?.user?.id) throw new Error('Login response was incomplete')
  saveSession(session)
  return session
}

export const signOut = async () => {
  try {
    await callRpc('app_logout')
  } catch {
    clearSession()
    return
  }
  clearSession()
}

export const nextVoucher = async (prefix: string, digits = 4): Promise<string> => {
  const session = getSession()
  if (!session) throw new Error('Session expired')
  if (!(await verifySupabaseOnline())) return tempVoucherNo(prefix)
  try {
    return await callRpc<string>('next_voucher_no', {
      p_company_code: session.company.company_code,
      p_prefix: prefix,
      p_digits: digits,
    })
  } catch (error) {
    if (isNetworkFailure(error)) { reportSupabaseUnreachable(); return tempVoucherNo(prefix) }
    throw error
  }
}

export type { FactoryResetResult } from './factoryResetClient'

export const factoryResetCompany = async (companyCode: string, businessMode?: BusinessMode | string) => {
  const { factoryResetCompanyDirect } = await import('./factoryResetClient')
  return factoryResetCompanyDirect(companyCode, businessMode)
}

