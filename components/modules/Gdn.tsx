'use client'

import React, { useEffect, useMemo, useState } from 'react'
import { Download, Eye, Pencil, Printer, Trash2 } from 'lucide-react'
import { callRpc, deleteRowTracked, insertRowTracked, listRows, nextVoucher, updateCascadeRow, updateCascadeRowTracked, updateRowTracked } from '@/lib/api'
import { downloadCsv } from '@/lib/csv'
import { errorMessage, quantity, todayIso } from '@/lib/format'
import {
  adjustCachedProductStock,
  closingMapFromProducts,
  dispatchMapFromLineItems,
  dispatchRestoreMap,
  issuedMapFromLedger,
} from '@/lib/inventory'
import { invoiceFromGdn } from '@/lib/invoice'
import { reconcileServerClosing } from '@/lib/liveStock'
import { verifySupabaseOnline } from '@/lib/connectivity'
import { invoiceForGdn, pendingSoRows, receiptsForInvoice, soProgress } from '@/lib/pipeline'
import { useRows } from '@/lib/useRows'
import type { Customer, LedgerRow, LineItem, Product } from '@/lib/types'
import { lockReason, recordLocked } from '@/lib/guards'
import { hasPermission } from '@/lib/permissions'
import { useApp } from '../AppProvider'
import { NextStepButton, PipelineBreadcrumb } from '../Pipeline'
import { PrintGdn } from '../print/Vouchers'
import { Button, Card, Field, Modal, Notice } from '../Ui'

export function Gdn() {
  const { session, tables, version, bump, showPrint, pipelineSeed, clearPipelineSeed, stockBalances, refreshStock } = useApp()
  const orders = useRows<LedgerRow>(() => listRows(tables!.ledger, { filters: { voucher_type: 'SALES_ORDER' }, order: 'created_at', ascending: false }), [tables?.ledger, version])
  const gdns = useRows<LedgerRow>(() => listRows(tables!.ledger, { filters: { voucher_type: 'GDN_GATE_PASS' }, order: 'created_at', ascending: false }), [tables?.ledger, version])
  const ledger = useRows<LedgerRow>(() => listRows(tables!.ledger, { order: 'created_at', ascending: false }), [tables?.ledger, version])
  const products = useRows<Product>(() => listRows(tables!.products), [tables?.products, version])
  const customers = useRows<Customer>(() => listRows(tables!.customers), [tables?.customers, version])
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<LedgerRow | null>(null)
  const [soNo, setSoNo] = useState('')
  const [date, setDate] = useState(todayIso())
  const [dispatch, setDispatch] = useState<Record<string, number>>({})
  const [header, setHeader] = useState({ vehicle_1: '', driver_1: '', remarks_1: '', vehicle_2: '', driver_2: '', remarks_2: '', outward_time: '' })
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [viewing, setViewing] = useState<LedgerRow | null>(null)
  const [completed, setCompleted] = useState<LedgerRow | null>(null)
  const [cancelConfirm, setCancelConfirm] = useState(false)

  // Live Closing Balance from the FG Stock Sheet formula:
  // Opening + Production/Inward − Issued/Dispatched (all posted GDNs).
  // `stockBalances` is the company-wide authoritative snapshot from the
  // server-side issued aggregate, so this preview never drifts from the sheet.
  const liveClosing = useMemo(
    () => ({
      ...closingMapFromProducts(products.rows, issuedMapFromLedger(ledger.rows)),
      ...stockBalances,
    }),
    [products.rows, ledger.rows, stockBalances],
  )

  // Refresh authoritative FG stock when the dispatch form opens.
  useEffect(() => {
    if (!showForm) return
    void refreshStock({ force: true })
  }, [showForm, refreshStock])

  useEffect(() => {
    const seedSo = pipelineSeed?.soNo
    if (!seedSo) return
    setEditing(null)
    setSoNo(seedSo)
    setDate(todayIso())
    setDispatch({})
    setHeader({ vehicle_1: '', driver_1: '', remarks_1: '', vehicle_2: '', driver_2: '', remarks_2: '', outward_time: '' })
    setError('')
    setShowForm(true)
    clearPipelineSeed()
  }, [pipelineSeed, clearPipelineSeed])

  if (!session || !tables) return null
  const canCreate = hasPermission(session.user.role, session.user.permissions, 'gdn_gate_pass', 'create')
  const canEdit = hasPermission(session.user.role, session.user.permissions, 'gdn_gate_pass', 'edit')
  const canDelete = hasPermission(session.user.role, session.user.permissions, 'gdn_gate_pass', 'delete')
  const canPrint = hasPermission(session.user.role, session.user.permissions, 'gdn_gate_pass', 'print')

  const selectableOrders = pendingSoRows(ledger.rows)
  const selectedOrder = ledger.rows.find((row) => row.voucher_type === 'SALES_ORDER' && row.voucher_no === soNo) || null
  const lines = selectedOrder?.line_items.filter((item) => Number(item.pending_ctns) > 0 || editing?.line_items.some((line) => line.product_id === item.product_id)) || []

  const hasUnsavedEntry = () =>
    Object.values(dispatch).some((value) => Number(value) > 0) ||
    Object.values(header).some((value) => String(value).trim() !== '')

  const requestClose = () => {
    if (hasUnsavedEntry()) {
      setCancelConfirm(true)
      return
    }
    setCancelConfirm(false)
    setShowForm(false)
  }

  const previewLines = lines.map((item) => {
    const product = products.rows.find((candidate) => candidate.id === item.product_id)
    const cartons = Number(dispatch[item.product_id] || 0)
    const previouslyDispatched = Number(editing?.line_items.find((line) => line.product_id === item.product_id)?.delivered_ctns || 0)
    const currentStock = Number(liveClosing[item.product_id] ?? product?.current_stock_ctns ?? 0)
    const available = currentStock + previouslyDispatched
    const afterDispatch = available - cartons
    const pcsPerCarton = Number(product?.pcs_per_carton || item.pcs_per_carton || 0)
    const maxAllowed = Math.max(0, Math.min(Number(item.pending_ctns) + previouslyDispatched, available))
    return { item, product, cartons, previouslyDispatched, currentStock, available, afterDispatch, pcsPerCarton, maxAllowed }
  })
  const dispatchTotals = previewLines.reduce(
    (total, line) => ({
      cartons: total.cartons + line.cartons,
      pcs: total.pcs + line.cartons * line.pcsPerCarton,
    }),
    { cartons: 0, pcs: 0 },
  )

  const openDispatch = (order: LedgerRow) => {
    if (!canCreate) { setError('Permission denied: create GDN'); return }
    setEditing(null); setSoNo(order.voucher_no); setDate(todayIso()); setDispatch({})
    setHeader({ vehicle_1: '', driver_1: '', remarks_1: '', vehicle_2: '', driver_2: '', remarks_2: '', outward_time: '' })
    setError(''); setCancelConfirm(false); setShowForm(true)
  }

  const openEdit = (row: LedgerRow) => {
    if (!canEdit) { setError('Permission denied: edit GDN'); return }
    const reason = lockReason(row, session.user, session.company)
    if (reason) { setError(reason); return }
    const linkedInvoice = invoiceForGdn(ledger.rows, row.voucher_no)
    if (linkedInvoice && receiptsForInvoice(ledger.rows, linkedInvoice.voucher_no).length) {
      setError('Locked: Bank Receipt already posted')
      return
    }
    setEditing(row)
    setSoNo(row.linked_so_no)
    setDate(row.voucher_date)
    const values: Record<string, number> = {}
    row.line_items.forEach((item) => { values[item.product_id] = Number(item.delivered_ctns) })
    setDispatch(values)
    setHeader({
      vehicle_1: row.vehicle_1, driver_1: row.driver_1, remarks_1: row.remarks_1,
      vehicle_2: row.vehicle_2, driver_2: row.driver_2, remarks_2: row.remarks_2,
      outward_time: row.outward_time,
    })
    setError(''); setCancelConfirm(false); setShowForm(true)
  }

  const save = async () => {
    setError('')
    try {
      if (!selectedOrder) throw new Error('Select an approved sales order')
      if (!editing && !selectableOrders.some((row) => row.voucher_no === selectedOrder.voucher_no)) {
        throw new Error('GDN can only be created from a pending or partial delivered sales order')
      }
      const sourceLines = selectedOrder.line_items.filter((item) => Number(item.pending_ctns) > 0 || editing?.line_items.some((line) => line.product_id === item.product_id))
      const built: LineItem[] = []
      for (const item of sourceLines) {
        const cartons = Number(dispatch[item.product_id] || 0)
        if (cartons <= 0) continue
        const product = products.rows.find((candidate) => candidate.id === item.product_id)
        const previouslyDispatched = Number(editing?.line_items.find((line) => line.product_id === item.product_id)?.delivered_ctns || 0)
        const available = Number(liveClosing[item.product_id] ?? product?.current_stock_ctns ?? 0) + previouslyDispatched
        if (cartons > Number(item.pending_ctns) + previouslyDispatched) throw new Error(`Dispatch exceeds pending quantity for ${item.product_name}`)
        if (cartons > available) throw new Error(`Insufficient FG stock for ${item.product_name}. Available: ${quantity(available)} cartons`)
        const pcsPerCarton = Number(product?.pcs_per_carton || item.pcs_per_carton || 0)
        built.push({
          ...item,
          delivered_ctns: cartons,
          pending_ctns: Math.max(Number(item.pending_ctns) - cartons, 0),
          pcs: cartons * pcsPerCarton,
        })
      }
      if (!built.length) throw new Error('Enter at least one dispatched carton quantity')
      const voucherNo = editing?.voucher_no || await nextVoucher('GDN-{YYYY}-{SEQ}', 2)
      const payload: any = {
        voucher_no: voucherNo,
        linked_so_no: selectedOrder.voucher_no,
        linked_gdn_no: voucherNo,
        voucher_date: date,
        customer_id: selectedOrder.customer_id,
        customer_name: selectedOrder.customer_name,
        ship_to_name: selectedOrder.ship_to_name,
        ship_to_address: selectedOrder.ship_to_address,
        cnic_ntn: selectedOrder.cnic_ntn,
        strn: selectedOrder.strn,
        filer_status: selectedOrder.filer_status,
        registration_status: selectedOrder.registration_status,
        line_items: built,
        total_cartons: built.reduce((sum, item) => sum + Number(item.delivered_ctns), 0),
        total_pcs: built.reduce((sum, item) => sum + Number(item.pcs), 0),
        ...header,
        status: 'DELIVERED' as const,
        created_by: session.user.username,
        booked_by_user_id: selectedOrder.booked_by_user_id || null,
        booked_by_name: selectedOrder.booked_by_name || null,
      }
      const linkedInvoice = editing ? invoiceForGdn(ledger.rows, editing.voucher_no) : null
      if (linkedInvoice && receiptsForInvoice(ledger.rows, linkedInvoice.voucher_no).length) {
        throw new Error('Locked: Bank Receipt already posted')
      }
      const previousDispatch = dispatchMapFromLineItems(editing?.line_items)
      const nextDispatch = dispatchMapFromLineItems(built)
      let saved: LedgerRow
      let queued = false
      if (editing) {
        const outcome = linkedInvoice
          ? await updateCascadeRowTracked<LedgerRow>(tables.ledger, editing.id, payload)
          : await updateRowTracked<LedgerRow>(tables.ledger, editing.id, payload)
        saved = outcome.row
        queued = outcome.queued
      } else {
        const outcome = await insertRowTracked<LedgerRow>(tables.ledger, { voucher_type: 'GDN_GATE_PASS', ...payload })
        saved = outcome.row
        queued = outcome.queued
      }
      // Online: the database trigger already deducted stock, so patching the
      // cache here would double-count until the next reload. Only patch the
      // cached products for a queued offline write — the same delta the trigger
      // will apply once the GDN reaches Supabase.
      if (queued) {
        await adjustCachedProductStock(tables.products, dispatchRestoreMap(previousDispatch, nextDispatch))
      }
      if (linkedInvoice) {
        const customer = customers.rows.find((item) => item.id === selectedOrder.customer_id) || null
        await updateCascadeRow<LedgerRow>(tables.ledger, linkedInvoice.id, invoiceFromGdn(saved, customer))
      }
      if (await verifySupabaseOnline()) {
        try {
          await callRpc('sync_sales_order', {
            p_company_code: session.company.company_code,
            p_so_no: selectedOrder.voucher_no,
          })
        } catch {
          // The ledger trigger also syncs the sales order; a transient RPC
          // failure must not discard an otherwise posted GDN.
        }
      }
      // Push the freshly deducted Closing Balance into the global store, the
      // offline cache and every other open tab/login immediately. The server
      // reconcile guarantees the persisted product rows match the formula even
      // for tenants whose ledger trigger is not attached.
      await reconcileServerClosing(session.company.company_code)
      await refreshStock({ force: true, broadcast: true, persist: true })
      setCompleted(saved)
      setNotice(queued
        ? (editing ? 'GDN updated offline; stock adjusted locally and queued for sync' : 'GDN saved offline; stock deducted locally and queued for sync')
        : (editing ? 'GDN updated, stock adjusted and invoice synced' : 'GDN created and stock deducted'))
      setShowForm(false)
      setCancelConfirm(false)
      bump()
      gdns.reload()
      orders.reload()
      products.reload()
      void ledger.reload()
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  const remove = async (row: LedgerRow) => {
    if (!canDelete) { setError('Permission denied: delete GDN'); return }
    const reason = lockReason(row, session.user, session.company)
    if (reason) { setError(reason); return }
    if (invoiceForGdn(ledger.rows, row.voucher_no)) { setError('Locked: Sales Tax Invoice already generated'); return }
    if (!window.confirm(`Delete GDN ${row.voucher_no}? Stock will be restored.`)) return
    try {
      const outcome = await deleteRowTracked(tables.ledger, row.id)
      // Only restore the local cache when the delete was queued offline; an
      // online delete is restored by the database trigger plus the reload below.
      if (outcome.queued) {
        await adjustCachedProductStock(tables.products, dispatchMapFromLineItems(row.line_items))
      }
      if (await verifySupabaseOnline()) {
        try {
          await callRpc('sync_sales_order', { p_company_code: session.company.company_code, p_so_no: row.linked_so_no })
        } catch {
          // The ledger trigger restores the sales order state on sync.
        }
      }
      // Restored stock must be visible everywhere immediately.
      await reconcileServerClosing(session.company.company_code)
      await refreshStock({ force: true, broadcast: true, persist: true })
      if (completed?.id === row.id) setCompleted(null)
      if (viewing?.id === row.id) setViewing(null)
      bump(); gdns.reload(); orders.reload(); products.reload(); void ledger.reload()
    } catch (caught) { setError(errorMessage(caught)) }
  }

  const exportGdns = () => downloadCsv('gdn_gate_passes_export.csv', [
    ['company_code', 'voucher_no', 'voucher_date', 'linked_so_no', 'customer_name', 'ship_to_name', 'total_cartons', 'total_pcs', 'vehicle_1', 'driver_1', 'outward_time', 'status'],
    ...gdns.rows.map((row) => [
      session.company.company_code, row.voucher_no, row.voucher_date, row.linked_so_no, row.customer_name,
      row.ship_to_name, row.total_cartons, row.total_pcs, row.vehicle_1, row.driver_1, row.outward_time, row.status,
    ]),
  ])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">GDN &amp; Gate Pass</h1>
          <p className="text-xs text-slate-500">Dispatch only against a pending or partial delivered sales order; FG stock is deducted automatically.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={exportGdns}><Download className="h-3.5 w-3.5" /> Export</Button>
        </div>
      </div>
      <PipelineBreadcrumb row={completed || viewing} ledger={ledger.rows} />
      {completed && !showForm && (
        <Card title={`Dispatch ${completed.voucher_no} ready for billing`} actions={<NextStepButton row={completed} ledger={ledger.rows} />}>
          <p className="text-xs text-slate-600">Generate the sales tax invoice from the dispatched quantities to complete the billing step.</p>
        </Card>
      )}
      {(error || gdns.error) && <Notice type="error">{error || gdns.error}</Notice>}
      {notice && !showForm && <Notice type="success">{notice}</Notice>}
      <Card
        title="Pending sales orders awaiting dispatch"
        subtitle="A GDN / Gate Pass can only be created from a Pending or Partial Delivered sales order with a remaining balance."
      >
        {!selectableOrders.length ? (
          <p className="text-xs text-slate-500">No pending sales orders. Create a Sales Order first, then dispatch from here.</p>
        ) : (
          <div className="grid gap-2 md:grid-cols-2">
            {selectableOrders.map((order) => {
              const progress = soProgress(ledger.rows, order)
              return (
                <div key={order.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <div className="text-xs">
                    <p className="font-bold text-blue-800">{order.voucher_no} · {order.customer_name}</p>
                    <p className="mt-0.5 text-slate-600">
                      Ordered {quantity(progress.ordered)} · Delivered {quantity(progress.delivered)} · Pending <strong className="text-blue-700">{quantity(progress.pending)}</strong> cartons
                    </p>
                  </div>
                  {canCreate && <Button onClick={() => openDispatch(order)}>Dispatch</Button>}
                </div>
              )
            })}
          </div>
        )}
      </Card>
      <Card>
        <div className="app-scroll overflow-x-auto">
          <table className="w-full min-w-[780px] text-left text-xs">
            <thead className="table-head">
              <tr><th className="px-3 py-2">Gate Pass No</th><th className="px-3 py-2">Linked SO</th><th className="px-3 py-2">Customer</th><th className="px-3 py-2 text-right">Cartons</th><th className="px-3 py-2">Vehicle</th><th className="px-3 py-2" /></tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {gdns.rows.map((row) => (
                <tr key={row.id} className="table-row">
                  <td className="px-3 py-2 font-bold text-blue-800">{row.voucher_no}{recordLocked(row, session.user, session.company) && <div><span className="rounded bg-red-100 px-2 py-0.5 text-[10px] font-bold text-red-700">Auto-Locked (&gt;3 Days)</span></div>}</td>
                  <td className="px-3 py-2">{row.linked_so_no}</td>
                  <td className="px-3 py-2">{row.customer_name}</td>
                  <td className="px-3 py-2 text-right">{quantity(row.total_cartons)}</td>
                  <td className="px-3 py-2">{row.vehicle_1}</td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex justify-end gap-1">
                      <Button variant="ghost" onClick={() => setViewing(row)}><Eye className="h-3.5 w-3.5" /></Button>
                      {canPrint && <Button variant="ghost" onClick={() => showPrint(<PrintGdn company={session.company} row={row} />)}><Printer className="h-3.5 w-3.5" /></Button>}
                      {canEdit && <Button variant="ghost" onClick={() => openEdit(row)}><Pencil className="h-3.5 w-3.5" /></Button>}
                      {canDelete && <Button variant="ghost" onClick={() => void remove(row)}><Trash2 className="h-3.5 w-3.5 text-red-600" /></Button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {showForm && (
        <Modal title={editing ? `Edit ${editing.voucher_no}` : `Dispatch against ${selectedOrder?.voucher_no || 'Sales Order'}`} onClose={requestClose} wide lockExit>
          <div className="space-y-4">
            {error && <Notice type="error">{error}</Notice>}
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Field label="Approved sales order" className="col-span-2">
                <select className="field-input" value={soNo} onChange={(event) => { setSoNo(event.target.value); setDispatch({}) }} disabled={Boolean(editing)}>
                  <option value="">Select order</option>
                  {selectableOrders.map((row) => <option key={row.id} value={row.voucher_no}>{row.voucher_no} — {row.customer_name} ({row.status})</option>)}
                  {editing && !selectableOrders.some((row) => row.voucher_no === editing.linked_so_no) && <option value={editing.linked_so_no}>{editing.linked_so_no} (editing)</option>}
                </select>
              </Field>
              <Field label="GDN date"><input className="field-input" type="date" value={date} onChange={(event) => setDate(event.target.value)} /></Field>
              <Field label="Outward time"><input className="field-input" value={header.outward_time} onChange={(event) => setHeader({ ...header, outward_time: event.target.value })} placeholder="HH:MM" /></Field>
            </div>
            {selectedOrder && (
              <div className="grid grid-cols-2 gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs md:grid-cols-4">
                <p><strong>Customer:</strong> {selectedOrder.customer_name}</p>
                <p><strong>Ship-To:</strong> {selectedOrder.ship_to_name}</p>
                <p className="col-span-2"><strong>Address:</strong> {selectedOrder.ship_to_address}</p>
              </div>
            )}
            <Notice type="info">Live stock preview: each row shows the true current Closing Balance from the Product / FG Stock sheet; entering a dispatch quantity instantly updates the &ldquo;After Dispatch&rdquo; balance. Posting deducts FG stock atomically for this company.</Notice>
            <div className="app-scroll overflow-x-auto">
              <table className="w-full min-w-[820px] text-left text-xs">
                <thead className="table-head"><tr><th className="px-2 py-2">Product</th><th className="px-2 py-2 text-right">Ordered</th><th className="px-2 py-2 text-right">Delivered</th><th className="px-2 py-2 text-right">Pending</th><th className="px-2 py-2 text-right">Live Closing</th><th className="px-2 py-2 text-right">After Dispatch</th><th className="px-2 py-2 text-right">Dispatch Ctns</th><th className="px-2 py-2 text-right">Dispatch Pcs</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {previewLines.map((line) => {
                    const { item, product, cartons, previouslyDispatched, available, afterDispatch, pcsPerCarton, maxAllowed } = line
                    const alreadyDelivered = Math.max(Number(item.ordered_ctns) - Number(item.pending_ctns), 0)
                    return (
                      <tr key={item.product_id}>
                        <td className="px-2 py-2 font-medium">{item.product_name}</td>
                        <td className="px-2 py-2 text-right">{quantity(item.ordered_ctns)}</td>
                        <td className="px-2 py-2 text-right">{quantity(alreadyDelivered)}</td>
                        <td className="px-2 py-2 text-right font-bold text-blue-700">{quantity(item.pending_ctns)}</td>
                        <td className="px-2 py-2 text-right">{product ? quantity(available) : '—'}{previouslyDispatched > 0 && <span className="block text-[10px] text-slate-400">incl. {quantity(previouslyDispatched)} on this GDN</span>}</td>
                        <td className={`px-2 py-2 text-right font-mono ${afterDispatch < 0 ? 'text-red-600' : 'text-emerald-700'}`}>{quantity(afterDispatch)}</td>
                        <td className="px-2 py-2 text-right">
                          <input className="field-input w-24 text-right" type="number" min="0" max={maxAllowed} value={dispatch[item.product_id] ?? 0} onChange={(event) => {
                            const raw = Number(event.target.value)
                            setDispatch((current) => ({ ...current, [item.product_id]: Math.max(0, Math.min(raw, maxAllowed)) }))
                          }} />
                        </td>
                        <td className="px-2 py-2 text-right">{quantity(cartons * pcsPerCarton)}</td>
                      </tr>
                    )
                  })}
                  {!previewLines.length && <tr><td colSpan={8} className="px-2 py-6 text-center text-slate-500">No pending sales orders available.</td></tr>}
                </tbody>
                {previewLines.length > 0 && (
                  <tfoot>
                    <tr className="border-t border-slate-200 bg-slate-50 font-bold text-slate-700">
                      <td className="px-2 py-2" colSpan={6}>Dispatch total</td>
                      <td className="px-2 py-2 text-right">{quantity(dispatchTotals.cartons)}</td>
                      <td className="px-2 py-2 text-right">{quantity(dispatchTotals.pcs)}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Field label="Vehicle #1"><input className="field-input" value={header.vehicle_1} onChange={(event) => setHeader({ ...header, vehicle_1: event.target.value })} /></Field>
              <Field label="Driver #1"><input className="field-input" value={header.driver_1} onChange={(event) => setHeader({ ...header, driver_1: event.target.value })} /></Field>
              <Field label="Remarks #1"><input className="field-input" value={header.remarks_1} onChange={(event) => setHeader({ ...header, remarks_1: event.target.value })} /></Field>
              <Field label="Vehicle #2"><input className="field-input" value={header.vehicle_2} onChange={(event) => setHeader({ ...header, vehicle_2: event.target.value })} /></Field>
              <Field label="Driver #2"><input className="field-input" value={header.driver_2} onChange={(event) => setHeader({ ...header, driver_2: event.target.value })} /></Field>
              <Field label="Remarks #2"><input className="field-input" value={header.remarks_2} onChange={(event) => setHeader({ ...header, remarks_2: event.target.value })} /></Field>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={requestClose}>Cancel</Button>
              <Button onClick={() => void save()}>{editing ? 'Update GDN' : 'Post GDN & Gate Pass'}</Button>
            </div>
            {cancelConfirm && (
              <Notice type="warn">
                <div className="flex flex-col gap-2">
                  <span>You have entered dispatch data. Are you sure you want to cancel? All unsaved changes will be lost.</span>
                  <div className="flex justify-end gap-2">
                    <Button variant="secondary" onClick={() => setCancelConfirm(false)}>Keep Editing</Button>
                    <Button variant="danger" onClick={() => { setCancelConfirm(false); setShowForm(false); }}>Discard & Exit</Button>
                  </div>
                </div>
              </Notice>
            )}
          </div>
        </Modal>
      )}

      {viewing && (
        <Modal title={`GDN / Gate Pass ${viewing.voucher_no}`} onClose={() => setViewing(null)} wide>
          <div className="space-y-3">
            <div className="flex justify-end"><NextStepButton row={viewing} ledger={ledger.rows} /></div>
            <PrintGdn company={session.company} row={viewing} />
          </div>
        </Modal>
      )}
    </div>
  )
}
