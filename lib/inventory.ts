import { getSessionCompanyCode, readCache, writeCache } from './offline'
import { piecesPerCarton, roundStock } from './stock'
import type { LedgerRow, LineItem, Product } from './types'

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
 * Issued / Dispatched per product = every quantity posted on a GDN / Gate Pass
 * voucher for the active company. This is the authoritative dispatch source,
 * so editing or deleting a GDN is reflected without any manual stock tweak.
 */
export const issuedMapFromLedger = (
  rows: Array<Pick<LedgerRow, 'voucher_type' | 'line_items'>> | null | undefined,
): DispatchMap => {
  const map: DispatchMap = {}
  for (const row of rows || []) {
    if (row?.voucher_type !== 'GDN_GATE_PASS') continue
    const dispatched = dispatchMapFromLineItems(row.line_items)
    for (const [productId, cartons] of Object.entries(dispatched)) {
      map[productId] = roundStock((map[productId] || 0) + cartons)
    }
  }
  return map
}

/** Strict accounting formula: Closing = Opening + Production/Inward − Issued/Dispatched. */
export const fgClosing = (opening: number, inward: number, issued: number): number =>
  roundStock(Number(opening || 0) + Number(inward || 0) - Number(issued || 0))

export interface ProductStock {
  opening: number
  inward: number
  issued: number
  closing: number
}

/**
 * Stock ledger for one product. The inward quantity is the stored
 * production_inward_ctns value (never calculated from closing).
 *
 * Legacy fallback: if the production_inward_ctns column has not been created
 * yet (migration 19 not run), the row still balances by deriving inward from
 * the stored closing balance so dispatch screens never show negative stock.
 */
export const productStock = (product: Product, issuedMap: DispatchMap): ProductStock => {
  const opening = roundStock(Number(product?.opening_stock_ctns || 0))
  const issued = roundStock(Number(issuedMap[String(product?.id || '')] || 0))
  const hasInward = product?.production_inward_ctns !== undefined && product?.production_inward_ctns !== null
  if (!hasInward) {
    const storedClosing = roundStock(Number(product?.current_stock_ctns || 0))
    const inward = roundStock(Math.max(storedClosing + issued - opening, 0))
    return { opening, inward, issued, closing: fgClosing(opening, inward, issued) }
  }
  const inward = roundStock(Number(product.production_inward_ctns || 0))
  return { opening, inward, issued, closing: fgClosing(opening, inward, issued) }
}

/** Live Closing Balance per product id, derived from the same formula as the FG sheet. */
export const closingMapFromProducts = (products: Product[], issuedMap: DispatchMap): DispatchMap => {
  const map: DispatchMap = {}
  for (const product of products || []) {
    map[String(product.id)] = productStock(product, issuedMap).closing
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
 * Stock Sheet is immediately correct while offline. current_stock_ctns is only
 * a cached copy of the formula closing balance.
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
    const perCarton = piecesPerCarton(product)
    return {
      ...product,
      current_stock_ctns: roundStock(Number(product?.current_stock_ctns || 0) + delta),
      current_stock_pcs: roundStock(Number(product?.current_stock_pcs || 0) + delta * perCarton),
      updated_at: now,
    }
  })
  await writeCache(companyCode, productsTable, next)
}
