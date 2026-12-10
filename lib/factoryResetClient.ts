import { isBusinessMode, type BusinessMode } from './businessModes'
import { errorMessage } from './format'
import { getSession } from './session'
import { supabase } from './supabase'

export interface FactoryResetResult {
  success: boolean
  companyCode: string
  deletedVouchers: number
  deletedProducts: number
  deletedCustomers: number
  resetCounters: number
  remainingVouchers: number
  remainingProducts: number
  remainingCustomers: number
  activeSequences: number
  stockCartons: number
  openingCartons: number
  method: 'rpc' | 'rest'
  businessMode?: string
  message: string
}

type Row = Record<string, any>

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

const check = (error: unknown, context: string) => {
  if (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${context}: ${message}`)
  }
}

const countRows = async (table: string, voucherType?: string) => {
  let query: any = supabase.from(table).select('id', { count: 'exact', head: true })
  if (voucherType) query = query.eq('voucher_type', voucherType)
  const { count, error } = await query
  check(error, `Unable to read ${table}`)
  return Number(count || 0)
}

const resolveCompany = async (requestedCode: string) => {
  let { data, error } = await supabase
    .from('sys_companies')
    .select('company_code')
    .eq('company_code', requestedCode)
    .limit(1)
  check(error, 'Unable to verify company')

  if (!data?.length) {
    const lower = await supabase
      .from('sys_companies')
      .select('company_code')
      .eq('company_code', requestedCode.toLowerCase())
      .limit(1)
    check(lower.error, 'Unable to verify company')
    data = lower.data
  }

  const code = String((data as Row[] | null)?.[0]?.company_code || '').toUpperCase()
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

const sumCartons = (rows: Row[], column: 'current_stock_ctns' | 'opening_stock_ctns') =>
  rows.reduce((total, row) => total + Number(row?.[column] || 0), 0)

const collectMetrics = async (
  code: string,
  ledger: string,
  products: string,
  customers: string,
  totals: ResetTotals,
  method: Metrics['method'],
  businessMode: string | null,
): Promise<Metrics> => {
  const remainingVouchers = await countRows(ledger)
  const remainingProducts = await countRows(products)
  const remainingCustomers = await countRows(customers)

  const productResult: any = await supabase.from(products).select('current_stock_ctns,opening_stock_ctns')
  check(productResult.error, 'Unable to verify product stock')
  const stockCartons = sumCartons(productResult.data || [], 'current_stock_ctns')
  const openingCartons = sumCartons(productResult.data || [], 'opening_stock_ctns')

  const counterResult: any = await supabase.from('sys_counters').select('last_number').eq('company_code', code)
  check(counterResult.error, 'Unable to verify document sequences')
  const activeSequences = (counterResult.data || []).filter((row: Row) => Number(row.last_number || 0) > 0).length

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

const resetWithRpc = async (code: string, businessMode: string | null): Promise<ResetTotals> => {
  const args: Record<string, string> = { p_company_code: code }
  if (businessMode) args.p_business_mode = businessMode
  const { data, error } = await supabase.rpc('factory_reset_company', args)
  if (error) throw error
  const payload = (data || {}) as Row
  return {
    deletedVouchers: Number(payload.deleted_ledger_rows || 0),
    deletedProducts: Number(payload.deleted_products || 0),
    deletedCustomers: Number(payload.deleted_customers || 0),
    resetCounters: Number(payload.reset_counters || 0),
  }
}

type MasterTotals = Pick<ResetTotals, 'deletedProducts' | 'deletedCustomers' | 'resetCounters'>

const wipeMasterData = async (customers: string, products: string, code: string): Promise<MasterTotals> => {
  const deletedCustomers = await countRows(customers)
  const { error: customerError } = await supabase.from(customers).delete().not('id', 'is', null)
  check(customerError, 'Unable to delete customers')

  const deletedProducts = await countRows(products)
  const { error: productError } = await supabase.from(products).delete().not('id', 'is', null)
  check(productError, 'Unable to delete products')

  const { error: demoUserError } = await supabase
    .from('sys_users')
    .delete()
    .eq('company_code', code)
    .eq('username', 'demo_booker')
  check(demoUserError, 'Unable to remove demo user')

  const { error: unlinkError } = await supabase
    .from('sys_users')
    .update({ linked_customer_id: null, linked_customer_ids: [] })
    .eq('company_code', code)
  check(unlinkError, 'Unable to clear customer links')

  const counterResult: any = await supabase
    .from('sys_counters')
    .select('doc_key', { count: 'exact', head: true })
    .eq('company_code', code)
  check(counterResult.error, 'Unable to read document sequences')
  const resetCounters = Number(counterResult.count || 0)

  const { error: counterError } = await supabase
    .from('sys_counters')
    .update({ last_number: 0 })
    .eq('company_code', code)
  check(counterError, 'Unable to reset document sequences')

  return { deletedProducts, deletedCustomers, resetCounters }
}

const resetWithRest = async (
  ledger: string,
  products: string,
  customers: string,
  code: string,
  businessMode: string | null,
): Promise<ResetTotals> => {
  let deletedVouchers = 0
  for (const voucherType of DELETE_ORDER) {
    deletedVouchers += await countRows(ledger, voucherType)
    const { error } = await supabase.from(ledger).delete().eq('voucher_type', voucherType)
    check(error, `Unable to delete ${voucherType} vouchers`)
  }

  const master = await wipeMasterData(customers, products, code)

  if (businessMode) {
    const { error: modeError } = await supabase
      .from('sys_companies')
      .update({ business_mode: businessMode })
      .eq('company_code', code)
    check(modeError, 'Unable to save business mode')
  }

  return { deletedVouchers, ...master }
}

export const factoryResetCompanyDirect = async (
  companyCode: string,
  businessMode?: BusinessMode | string,
): Promise<FactoryResetResult> => {
  try {
    const token = getSession()?.token?.trim()
    if (!token) throw new Error('Session expired')

    const { data: isSuper, error: authError } = await supabase.rpc('is_super_admin')
    if (authError || isSuper !== true) throw new Error('Administrator access required')

    const requestedCode = String(companyCode || '').trim().toUpperCase()
    if (!/^[A-Z][A-Z0-9_]{0,19}$/.test(requestedCode)) throw new Error('Enter a valid company code')

    const rawBusinessMode = businessMode ? String(businessMode).trim().toUpperCase() : null
    if (rawBusinessMode && !isBusinessMode(rawBusinessMode)) throw new Error('Select a valid business mode')

    const target = await resolveCompany(requestedCode)

    let method: Metrics['method'] = 'rpc'
    let totals: ResetTotals
    try {
      totals = await resetWithRpc(target.code, rawBusinessMode)
      const master = await wipeMasterData(target.customers, target.products, target.code)
      totals = {
        deletedVouchers: totals.deletedVouchers,
        deletedProducts: Math.max(totals.deletedProducts, master.deletedProducts),
        deletedCustomers: Math.max(totals.deletedCustomers, master.deletedCustomers),
        resetCounters: Math.max(totals.resetCounters, master.resetCounters),
      }
    } catch {
      method = 'rest'
      totals = await resetWithRest(target.ledger, target.products, target.customers, target.code, rawBusinessMode)
    }

    const metrics = await collectMetrics(
      target.code,
      target.ledger,
      target.products,
      target.customers,
      totals,
      method,
      rawBusinessMode,
    )

    return {
      success: true,
      ...metrics,
      businessMode: rawBusinessMode || undefined,
      message: `Factory reset complete for ${target.code}`,
    }
  } catch (caught) {
    throw new Error(errorMessage(caught) || 'Factory reset failed')
  }
}
