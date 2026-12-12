import { callRpc, listRows } from './api'
import { verifySupabaseOnline } from './connectivity'
import { closingMapFromProducts, issuedMapFromLedger, type DispatchMap } from './inventory'
import { writeCache } from './offline'
import { piecesPerCarton, roundStock } from './stock'
import type { LedgerRow, Product } from './types'

/**
 * Live FG stock service.
 *
 * The Product / FG Stock sheet is authoritative:
 *   Closing = Opening + Production/Inward − Issued/Dispatched
 *
 * `Issued/Dispatched` is summed server-side by `fg_issued_ctns()` from every
 * posted GDN / Gate Pass. That RPC is SECURITY DEFINER, so Customer /
 * Distributor logins get the company-wide issued quantity even though their
 * ledger RLS only exposes their own vouchers. This is what keeps the Sales
 * Orders screen in lock-step with the FG Stock sheet for every role.
 */

const RPC_CONCURRENCY = 6
const STOCK_EVENT = 'ozone-stock-updated'
const STOCK_STORAGE_KEY = 'ozone-stock-refresh'

export interface LiveStockOptions {
  productsTable: string
  products: Product[]
  ledgerRows?: LedgerRow[]
  preferServer?: boolean
  forceOnlineCheck?: boolean
}

export interface LiveStockSnapshot {
  balances: DispatchMap
  products: Product[]
  source: 'server' | 'ledger' | 'cache'
  online: boolean
  updatedAt: string
}

/** Closing balances currently stored on the product rows (offline fallback). */
export const cachedClosingMap = (products: Product[]): DispatchMap => {
  const map: DispatchMap = {}
  for (const product of products || []) {
    map[String(product.id)] = roundStock(Number(product.current_stock_ctns || 0))
  }
  return map
}

/**
 * Server-authoritative Issued/Dispatched per product. Returns null when the
 * device is offline or the RPC is unavailable, so callers can fall back to the
 * local ledger/cache without ever throwing.
 */
export const fetchServerIssuedMap = async (productsTable: string, products: Product[]): Promise<DispatchMap | null> => {
  if (!productsTable) return null
  if (!products.length) return {}
  if (!(await verifySupabaseOnline())) return null

  const ids = products.map((product) => String(product.id || '')).filter(Boolean)
  const map: DispatchMap = {}
  try {
    for (let start = 0; start < ids.length; start += RPC_CONCURRENCY) {
      const batch = ids.slice(start, start + RPC_CONCURRENCY)
      const results = await Promise.all(batch.map(async (id) => {
        const issued = await callRpc<number | string>('fg_issued_ctns', {
          p_products_table: productsTable,
          p_product_id: id,
        })
        return [id, roundStock(Number(issued || 0))] as const
      }))
      for (const [id, issued] of results) map[id] = issued
    }
    return map
  } catch {
    return null
  }
}

/**
 * Resolve live Closing balances. Online: use the server-wide issued map.
 * If the RPC is unavailable: use the ledger rows when provided, otherwise the
 * product rows' cached Closing (which the offline GDN handler keeps adjusted).
 */
export const loadLiveStockSnapshot = async ({
  productsTable,
  products,
  ledgerRows,
  preferServer = true,
  forceOnlineCheck = false,
}: LiveStockOptions): Promise<LiveStockSnapshot> => {
  const online = await verifySupabaseOnline(forceOnlineCheck)
  const issued = preferServer && online ? await fetchServerIssuedMap(productsTable, products) : null

  let balances: DispatchMap
  let source: LiveStockSnapshot['source']
  if (issued) {
    balances = closingMapFromProducts(products, issued)
    source = 'server'
  } else if (ledgerRows) {
    balances = closingMapFromProducts(products, issuedMapFromLedger(ledgerRows))
    source = 'ledger'
  } else {
    balances = cachedClosingMap(products)
    source = 'cache'
  }

  return {
    balances,
    products,
    source,
    online,
    updatedAt: new Date().toISOString(),
  }
}

/**
 * Write the resolved Closing balances back into the offline product cache so a
 * later offline session still starts from the last known live values.
 */
export const persistClosingBalances = async (
  companyCode: string,
  productsTable: string,
  products: Product[],
  balances: DispatchMap,
) => {
  if (!companyCode || !productsTable || !products.length) return
  const now = new Date().toISOString()
  const rows = products.map((product) => {
    const closing = balances[String(product.id)]
    if (closing === undefined) return product
    return {
      ...product,
      current_stock_ctns: roundStock(closing),
      current_stock_pcs: roundStock(closing * piecesPerCarton(product)),
      updated_at: now,
    }
  })
  await writeCache(companyCode, productsTable, rows)
}

/**
 * Server-side self-heal. `ensure_company_fg_formula` is SECURITY DEFINER and
 * idempotent: it re-attaches the Closing formula trigger and rewrites any
 * product row whose stored Closing drifted from
 * `Opening + Production/Inward − Issued/Dispatched`.
 *
 * Called after a GDN create/update/delete so the persisted `current_stock_ctns`
 * (used by reports, dashboards and offline sessions) can never stay stale even
 * if the ledger trigger is missing on a tenant table.
 */
export const reconcileServerClosing = async (companyCode: string): Promise<boolean> => {
  if (!companyCode) return false
  if (!(await verifySupabaseOnline())) return false
  try {
    await callRpc('ensure_company_fg_formula', { p_company_code: companyCode })
    return true
  } catch {
    return false
  }
}

/** Read the freshest product rows available (server when online, cache offline). */
export const loadLiveProducts = (productsTable: string) =>
  listRows<Product>(productsTable, { order: 'product_name' })

/** Notify this tab plus other open tabs/logins that stock changed. */
export const broadcastStockUpdated = () => {
  if (typeof window === 'undefined') return
  const stamp = Date.now()
  try {
    window.dispatchEvent(new CustomEvent(STOCK_EVENT, { detail: { at: stamp } }))
  } catch {
    // CustomEvent is always available in supported browsers; ignore failures.
  }
  try {
    window.localStorage.setItem(STOCK_STORAGE_KEY, String(stamp))
  } catch {
    // localStorage can be unavailable in private mode; the in-tab state is enough.
  }
}

export const STOCK_UPDATED_EVENT = STOCK_EVENT
export const STOCK_REFRESH_STORAGE_KEY = STOCK_STORAGE_KEY
