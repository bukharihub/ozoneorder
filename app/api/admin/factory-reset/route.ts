import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { NextResponse, type NextRequest } from 'next/server'
import { isBusinessMode } from '@/lib/businessModes'
import { errorMessage } from '@/lib/format'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' }
const DELETE_ORDER = ['BANK_RECEIPT', 'SALES_TAX_INVOICE', 'GDN_GATE_PASS', 'SALES_ORDER'] as const

type ResetTotals = {
  deletedVouchers: number
  deletedProducts: number
  deletedCustomers: number
  resetCounters: number
}

type Metrics = ResetTotals & {
  companyCode: string
  remainingVouchers: number
  remainingProducts: number
  remainingCustomers: number
  activeSequences: number
  stockCartons: number
  openingCartons: number
  method: 'rpc' | 'rest'
  businessMode: string | null
}

const makeClient = (url: string, key: string, token: string) =>
  createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      headers: { 'x-ozone-session': token, 'Cache-Control': 'no-cache' },
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers || {})
        headers.set('x-ozone-session', token)
        headers.set('Cache-Control', 'no-cache')
        return globalThis.fetch(input as RequestInfo, { ...init, headers, cache: 'no-store' })
      },
    },
  })

const check = (error: any, context: string) => {
  if (error) throw new Error(`${context}: ${error.message || String(error)}`)
}

const countRows = async (client: SupabaseClient, table: string, voucherType?: string) => {
  let query: any = client.from(table).select('id', { count: 'exact', head: true })
  if (voucherType) query = query.eq('voucher_type', voucherType)
  const { count, error } = await query
  check(error, `Unable to read ${table}`)
  return Number(count || 0)
}

const resolveCompany = async (client: SupabaseClient, requestedCode: string) => {
  let { data, error } = await client
    .from('sys_companies')
    .select('company_code')
    .eq('company_code', requestedCode)
    .limit(1)
  check(error, 'Unable to verify company')

  if (!data?.length) {
    const lower = await client
      .from('sys_companies')
      .select('company_code')
      .eq('company_code', requestedCode.toLowerCase())
      .limit(1)
    check(lower.error, 'Unable to verify company')
    data = lower.data
  }

  const code = String(data?.[0]?.company_code || '').toUpperCase()
  if (!code) throw new Error('Company not found')
  const prefix = code.toLowerCase()
  if (!/^[a-z][a-z0-9_]{0,19}$/.test(prefix)) throw new Error('Company code cannot be used for data tables')
  return {
    code,
    prefix,
    ledger: `${prefix}_master_ledger`,
    products: `${prefix}_products`,
    customers: `${prefix}_customers`,
  }
}

const sumCartons = (rows: any[], column: 'current_stock_ctns' | 'opening_stock_ctns') =>
  rows.reduce((total, row) => total + Number(row?.[column] || 0), 0)

const collectMetrics = async (
  client: SupabaseClient,
  code: string,
  ledger: string,
  products: string,
  customers: string,
  totals: ResetTotals,
  method: Metrics['method'],
  businessMode: string | null,
): Promise<Metrics> => {
  const remainingVouchers = await countRows(client, ledger)
  const remainingProducts = await countRows(client, products)
  const remainingCustomers = await countRows(client, customers)

  const productResult: any = await client.from(products).select('current_stock_ctns,opening_stock_ctns')
  check(productResult.error, 'Unable to verify product stock')
  const stockCartons = sumCartons(productResult.data || [], 'current_stock_ctns')
  const openingCartons = sumCartons(productResult.data || [], 'opening_stock_ctns')

  const counterResult: any = await client.from('sys_counters').select('last_number').eq('company_code', code)
  check(counterResult.error, 'Unable to verify document sequences')
  const activeSequences = (counterResult.data || []).filter((row: any) => Number(row.last_number || 0) > 0).length

  if (
    remainingVouchers !== 0 ||
    remainingProducts !== 0 ||
    remainingCustomers !== 0 ||
    activeSequences !== 0
  ) {
    throw new Error(
      `Reset verification failed: vouchers ${remainingVouchers}, products ${remainingProducts}, customers ${remainingCustomers}, active sequences ${activeSequences} still remain`,
    )
  }

  return {
    companyCode: code,
    ...totals,
    remainingVouchers,
    remainingProducts,
    remainingCustomers,
    activeSequences,
    stockCartons,
    openingCartons,
    method,
    businessMode,
  }
}

const resetWithRpc = async (client: SupabaseClient, code: string, businessMode: string | null): Promise<ResetTotals> => {
  const args: Record<string, string> = { p_company_code: code }
  if (businessMode) args.p_business_mode = businessMode
  const { data, error } = await client.rpc('factory_reset_company', args)
  if (error) throw error
  const payload = (data || {}) as any
  return {
    deletedVouchers: Number(payload.deleted_ledger_rows || 0),
    deletedProducts: Number(payload.deleted_products || 0),
    deletedCustomers: Number(payload.deleted_customers || 0),
    resetCounters: Number(payload.reset_counters || 0),
  }
}

type MasterTotals = Pick<ResetTotals, 'deletedProducts' | 'deletedCustomers' | 'resetCounters'>

// Delete every Product/FG and Customer row so reports and stock start from zero.
// This also cleans the generated demo booker and resets document sequences.
// It is intentionally idempotent so it can run after the RPC as a safety net
// for databases still holding an older factory_reset_company that only reset
// stock to opening balances instead of wiping master data.
const wipeMasterData = async (
  client: SupabaseClient,
  customers: string,
  products: string,
  code: string,
): Promise<MasterTotals> => {
  const deletedCustomers = await countRows(client, customers)
  const { error: customerError } = await client.from(customers).delete().not('id', 'is', null)
  check(customerError, 'Unable to delete customers')

  const deletedProducts = await countRows(client, products)
  const { error: productError } = await client.from(products).delete().not('id', 'is', null)
  check(productError, 'Unable to delete products')

  const { error: demoUserError } = await client
    .from('sys_users')
    .delete()
    .eq('company_code', code)
    .eq('username', 'demo_booker')
  check(demoUserError, 'Unable to remove demo user')

  const { error: unlinkError } = await client
    .from('sys_users')
    .update({ linked_customer_id: null, linked_customer_ids: [] })
    .eq('company_code', code)
  check(unlinkError, 'Unable to clear customer links')

  const counterResult: any = await client
    .from('sys_counters')
    .select('doc_key', { count: 'exact', head: true })
    .eq('company_code', code)
  check(counterResult.error, 'Unable to read document sequences')
  const resetCounters = Number(counterResult.count || 0)

  const { error: counterError } = await client
    .from('sys_counters')
    .update({ last_number: 0 })
    .eq('company_code', code)
  check(counterError, 'Unable to reset document sequences')

  return { deletedProducts, deletedCustomers, resetCounters }
}

const resetWithRest = async (
  client: SupabaseClient,
  ledger: string,
  products: string,
  customers: string,
  code: string,
  businessMode: string | null,
): Promise<ResetTotals> => {
  let deletedVouchers = 0
  for (const voucherType of DELETE_ORDER) {
    deletedVouchers += await countRows(client, ledger, voucherType)
    const { error } = await client.from(ledger).delete().eq('voucher_type', voucherType)
    check(error, `Unable to delete ${voucherType} vouchers`)
  }

  const master = await wipeMasterData(client, customers, products, code)

  if (businessMode) {
    const { error: modeError } = await client
      .from('sys_companies')
      .update({ business_mode: businessMode })
      .eq('company_code', code)
    check(modeError, 'Unable to save business mode')
  }

  return { deletedVouchers, ...master }
}

export async function POST(request: NextRequest) {
  try {
    const token = request.headers.get('x-ozone-session')?.trim()
    if (!token) return NextResponse.json({ success: false, error: 'Session expired' }, { status: 401, headers: NO_STORE })

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim()
    if (!url || !anonKey) {
      return NextResponse.json({ success: false, error: 'Backend is not configured' }, { status: 503, headers: NO_STORE })
    }

    const anonClient = makeClient(url, anonKey, token)
    const { data: isSuper, error: authError } = await anonClient.rpc('is_super_admin')
    if (authError || isSuper !== true) {
      return NextResponse.json({ success: false, error: 'Administrator access required' }, { status: 403, headers: NO_STORE })
    }

    const body: any = await request.json().catch(() => ({}))
    const requestedCode = String(body?.companyCode || '').trim().toUpperCase()
    if (!/^[A-Z][A-Z0-9_]{0,19}$/.test(requestedCode)) {
      return NextResponse.json({ success: false, error: 'Enter a valid company code' }, { status: 400, headers: NO_STORE })
    }

    const rawBusinessMode = body?.businessMode ?? body?.business_mode
    const businessMode = rawBusinessMode ? String(rawBusinessMode).trim().toUpperCase() : null
    if (businessMode && !isBusinessMode(businessMode)) {
      return NextResponse.json({ success: false, error: 'Select a valid business mode' }, { status: 400, headers: NO_STORE })
    }

    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
    const client = serviceKey ? makeClient(url, serviceKey, token) : anonClient
    const target = await resolveCompany(client, requestedCode)

    let metrics: Metrics
    let method: Metrics['method'] = 'rpc'
    let totals: ResetTotals
    try {
      totals = await resetWithRpc(client, target.code, businessMode)
      // Safety net: an older factory_reset_company may report success while
      // only restoring stock to opening balances. Always guarantee master data
      // (Products/FG + Customers) is fully wiped so no default/demo rows remain.
      const master = await wipeMasterData(client, target.customers, target.products, target.code)
      totals = {
        deletedVouchers: totals.deletedVouchers,
        deletedProducts: Math.max(totals.deletedProducts, master.deletedProducts),
        deletedCustomers: Math.max(totals.deletedCustomers, master.deletedCustomers),
        resetCounters: Math.max(totals.resetCounters, master.resetCounters),
      }
    } catch {
      method = 'rest'
      totals = await resetWithRest(client, target.ledger, target.products, target.customers, target.code, businessMode)
    }

    metrics = await collectMetrics(
      client,
      target.code,
      target.ledger,
      target.products,
      target.customers,
      totals,
      method,
      businessMode,
    )

    return NextResponse.json(
      {
        success: true,
        ...metrics,
        message: `Factory reset complete for ${target.code}`,
      },
      { headers: NO_STORE },
    )
  } catch (caught) {
    return NextResponse.json(
      { success: false, error: errorMessage(caught) || 'Factory reset failed' },
      { status: 500, headers: NO_STORE },
    )
  }
}
