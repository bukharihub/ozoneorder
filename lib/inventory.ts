import { getSessionCompanyCode, readCache, writeCache } from './offline'
import type { LineItem } from './types'

export type DispatchMap = Record<string, number>

/** Sum dispatched cartons per product from a voucher's line items. */
export const dispatchMapFromLineItems = (items: Array<Partial<LineItem>> | null | undefined): DispatchMap => {
  const map: DispatchMap = {}
  for (const item of items || []) {
    const productId = String(item?.product_id || '')
    const cartons = Number(item?.delivered_ctns || 0)
    if (!productId || !Number.isFinite(cartons) || cartons === 0) continue
    map[productId] = (map[productId] || 0) + cartons
  }
  return map
}

/**
 * Positive values restore stock, negative values deduct stock.
 * Used for edits: the difference between what was already deducted and what
 * the new voucher will deduct.
 */
export const dispatchRestoreMap = (previous: DispatchMap, next: DispatchMap): DispatchMap => {
  const ids = new Set([...Object.keys(previous), ...Object.keys(next)])
  const delta: DispatchMap = {}
  ids.forEach((id) => {
    const value = Number(previous[id] || 0) - Number(next[id] || 0)
    if (value) delta[id] = value
  })
  return delta
}

/**
 * Keep the offline product cache in step with a queued GDN write.
 *
 * The Supabase trigger performs the authoritative deduction when the queued
 * ledger row syncs, so this helper must never enqueue a second product update
 * (that would double-deduct). It only patches the IndexedDB cache so the FG
 * Stock Sheet is immediately correct while offline.
 */
export const adjustCachedProductStock = async (productsTable: string, cartonDelta: DispatchMap) => {
  const companyCode = getSessionCompanyCode()
  if (!companyCode || !productsTable) return
  const rows = await readCache(companyCode, productsTable)
  if (!rows?.length) return
  const hasDelta = Object.values(cartonDelta).some((value) => Number(value) !== 0)
  if (!hasDelta) return
  const now = new Date().toISOString()
  const next = rows.map((product: any) => {
    const delta = Number(cartonDelta[String(product?.id || '')] || 0)
    if (!delta) return product
    const pcsPerCarton = Number(product?.pcs_per_carton || 0)
      || Number(product?.diapers_per_bag || 0) * Number(product?.bags_per_carton || 0)
    return {
      ...product,
      current_stock_ctns: Number(product?.current_stock_ctns || 0) + delta,
      current_stock_pcs: Number(product?.current_stock_pcs || 0) + delta * pcsPerCarton,
      updated_at: now,
    }
  })
  await writeCache(companyCode, productsTable, next)
}
