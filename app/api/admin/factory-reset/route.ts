import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { NextResponse, type NextRequest } from 'next/server'
import { isBusinessMode } from '@/lib/businessModes'
import { errorMessage } from '@/lib/format'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' }
const DELETE_ORDER = ['BANK_RECEIPT', 'SALES_TAX_INVOICE', 'GDN_GATE_PASS', 'SALES_ORDER'] as const

type Metrics = {
  companyCode: string
  deletedVouchers: number
  resetCounters: number
  remainingVouchers: number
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
  return { code, prefix, ledger: `${prefix}_master_ledger`, products: `${prefix}_products` }
}

const sumCartons = (rows: any[], column: 'current_stock_ctns' | 'opening_stock_ctns') =>
  rows.reduce((total, row) => total + Number(row?.[column] || 0), 0)

const collectMetrics = async (
  client: SupabaseClient,
  code: string,
  ledger: string,
  products: string,
  deletedVouchers: number,
  resetCounters: number,
  method: Metrics['method'],
  businessMode: string | null,
): Promise<Metrics> => {
  const remainingVouchers = await countRows(client, ledger)

  const productResult: any = await client.from(products).select('current_stock_ctns,opening_stock_ctns')
  check(productResult.error, 'Unable to verify product stock')
  const stockCartons = sumCartons(productResult.data || [], 'current_stock_ctns')
  const openingCartons = sumCartons(productResult.data || [], 'opening_stock_ctns')

  const counterResult: any = await client.from('sys_counters').select('last_number').eq('company_code', code)
  check(counterResult.error, 'Unable to verify document sequences')
  const activeSequences = (counterResult.data || []).filter((row: any) => Number(row.last_number || 0) > 0).length

  if (remainingVouchers !== 0 || activeSequences !== 0) {
    throw new Error('Reset verification failed: vouchers or document sequences still remain')
  }

  return {
    companyCode: code,
    deletedVouchers,
    resetCounters,
    remainingVouchers,
    activeSequences,
    stockCartons,
    openingCartons,
    method,
    businessMode,
  }
}

const resetWithRpc = async (client: SupabaseClient, code: string, businessMode: string | null) => {
  const args: Record<string, string> = { p_company_code: code }
  if (businessMode) args.p_business_mode = businessMode
  const { data, error } = await client.rpc('factory_reset_company', args)
  if (error) throw error
  return Number((data as any)?.deleted_ledger_rows || 0)
}

const resetWithRest = async (client: SupabaseClient, ledger: string, products: string, code: string, businessMode: string | null) => {
  let deletedVouchers = 0
  for (const voucherType of DELETE_ORDER) {
    deletedVouchers += await countRows(client, ledger, voucherType)
    const { error } = await client.from(ledger).delete().eq('voucher_type', voucherType)
    check(error, `Unable to delete ${voucherType} vouchers`)
  }

  const productResult: any = await client.from(products).select('id,opening_stock_ctns,pcs_per_carton')
  check(productResult.error, 'Unable to read product opening balances')
  for (const row of productResult.data || []) {
    const opening = Number(row.opening_stock_ctns || 0)
    const cartonsPerUnit = Number(row.pcs_per_carton || 0)
    const { error } = await client
      .from(products)
      .update({
        current_stock_ctns: opening,
        current_stock_pcs: opening * Math.max(cartonsPerUnit, 1),
      })
      .eq('id', row.id)
    check(error, 'Unable to restore product opening stock')
  }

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

  if (businessMode) {
    const { error: modeError } = await client
      .from('sys_companies')
      .update({ business_mode: businessMode })
      .eq('company_code', code)
    check(modeError, 'Unable to save business mode')
  }

  return { deletedVouchers, resetCounters }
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
    let deletedVouchers = 0
    let resetCounters = 0
    try {
      deletedVouchers = await resetWithRpc(client, target.code, businessMode)
      const { count: counterCount, error: countersError } = await client
        .from('sys_counters')
        .select('doc_key', { count: 'exact', head: true })
        .eq('company_code', target.code)
      check(countersError, 'Unable to read document sequences')
      resetCounters = Number(counterCount || 0)
    } catch {
      method = 'rest'
      const fallback = await resetWithRest(client, target.ledger, target.products, target.code, businessMode)
      deletedVouchers = fallback.deletedVouchers
      resetCounters = fallback.resetCounters
    }

    metrics = await collectMetrics(client, target.code, target.ledger, target.products, deletedVouchers, resetCounters, method, businessMode)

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
