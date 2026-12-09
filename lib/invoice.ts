import { amountInWords, calculateTotals, lineExclusive } from './calc'
import type { Customer, LedgerRow, LineItem, VoucherStatus, VoucherTotals } from './types'

export interface InvoiceFromGdn {
  linked_so_no: string
  linked_gdn_no: string
  customer_id: string | null
  customer_name: string
  ship_to_name: string
  ship_to_address: string
  cnic_ntn: string
  strn: string
  filer_status: string
  registration_status: 'Register' | 'Unregister'
  line_items: LineItem[]
  total_cartons: number
  total_pcs: number
  total_exclusive_value: number
  sales_tax_18: number
  further_tax_4: number
  amount_before_236g: number
  advance_tax_236g: number
  net_invoice_total: number
  amount_in_words: string
  status: VoucherStatus
}

export const invoiceRegistration = (gdn: LedgerRow, customer?: Customer | null): 'Register' | 'Unregister' =>
  customer?.registration_status || gdn.registration_status || 'Unregister'

export const invoiceTaxRate = (gdn: LedgerRow, customer?: Customer | null) => {
  if (customer?.tax_rate_236g !== undefined && customer?.tax_rate_236g !== null) {
    return Number(customer.tax_rate_236g)
  }
  return gdn.filer_status === 'Filer' ? 0.001 : 0.02
}

export const invoiceLinesFromGdn = (gdn: LedgerRow, customer?: Customer | null): LineItem[] => {
  const registration = invoiceRegistration(gdn, customer)
  return (gdn.line_items || []).map((item) => {
    const cartons = Number(item.delivered_ctns || 0)
    const pcs = Number(item.pcs || 0)
    const rate = Number(item.rate || 0)
    return {
      ...item,
      ordered_ctns: cartons,
      delivered_ctns: cartons,
      pending_ctns: 0,
      pcs,
      rate,
      exclusive_value: lineExclusive(registration, {
        cartons,
        pcs,
        diaperRate: rate,
        cartonRate: rate,
      }),
    }
  })
}

export const invoiceTotalsFromGdn = (gdn: LedgerRow, customer?: Customer | null, lines?: LineItem[]): VoucherTotals => {
  const registration = invoiceRegistration(gdn, customer)
  const invoiceLines = lines || invoiceLinesFromGdn(gdn, customer)
  return calculateTotals(registration, invoiceTaxRate(gdn, customer), invoiceLines.map((line) => ({
    cartons: Number(line.delivered_ctns),
    pcs: Number(line.pcs),
    diaperRate: Number(line.rate),
    cartonRate: Number(line.rate),
  })))
}

export const invoiceFromGdn = (gdn: LedgerRow, customer?: Customer | null): InvoiceFromGdn => {
  const lineItems = invoiceLinesFromGdn(gdn, customer)
  const totals = invoiceTotalsFromGdn(gdn, customer, lineItems)
  return {
    linked_so_no: gdn.linked_so_no,
    linked_gdn_no: gdn.voucher_no,
    customer_id: gdn.customer_id,
    customer_name: gdn.customer_name,
    ship_to_name: gdn.ship_to_name,
    ship_to_address: gdn.ship_to_address,
    cnic_ntn: gdn.cnic_ntn,
    strn: gdn.strn,
    filer_status: customer?.income_tax_status || gdn.filer_status,
    registration_status: invoiceRegistration(gdn, customer),
    line_items: lineItems,
    total_cartons: lineItems.reduce((sum, item) => sum + Number(item.delivered_ctns), 0),
    total_pcs: lineItems.reduce((sum, item) => sum + Number(item.pcs), 0),
    total_exclusive_value: totals.exclusive,
    sales_tax_18: totals.salesTax,
    further_tax_4: totals.furtherTax,
    amount_before_236g: totals.amountBefore236g,
    advance_tax_236g: totals.advanceTax,
    net_invoice_total: totals.netTotal,
    amount_in_words: amountInWords(totals.netTotal),
    status: 'INVOICED',
  }
}
