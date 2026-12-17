'use client'

import React, { useMemo, useRef, useState } from 'react'
import { Download, Pencil, Plus, Trash2, Upload } from 'lucide-react'
import { deleteRow, insertRow, listRows, updateRow } from '@/lib/api'
import { downloadCsv, parseCsv } from '@/lib/csv'
import { errorMessage, quantity } from '@/lib/format'
import { hasPermission } from '@/lib/permissions'
import {
  businessModeLabel,
  businessModeTemplate,
  PRODUCT_EXPORT_COLUMNS,
  PRODUCT_TEMPLATE_COLUMNS,
} from '@/lib/businessModes'
import { fgClosing, issuedMapFromLedger, productStock } from '@/lib/inventory'
import { deriveProductRates } from '@/lib/rates'
import {
  fromStockUnit,
  lowStockCartons,
  piecesPerCarton,
  roundStock,
  stockUnitOption,
  stockUnitOptions,
  toStockUnit,
  type StockUnit,
} from '@/lib/stock'
import { useRows } from '@/lib/useRows'
import type { LedgerRow, Product } from '@/lib/types'
import { useApp } from '../AppProvider'
import { Button, Card, Field, Modal, Notice } from '../Ui'

const empty = {
  size_category: 'NB',
  product_type: 'UNREGISTERED' as 'REGISTERED' | 'UNREGISTERED',
  product_name: '',
  hs_code: '9619.0090',
  diapers_per_bag: 50,
  bags_per_carton: 8,
  opening_stock_ctns: 0,
  production_inward_ctns: 0,
  per_diaper_rate: 0,
  per_carton_rate: 0,
  per_bag_rate: 0,
}

type ProductFormState = typeof empty
type StockField = 'opening' | 'inward'

const MIGRATION_HINT =
  'Database update required: run supabase/erp/19_fg_stock_opening_inward_formula.sql in the Supabase SQL Editor, then refresh.'

const stockErrorMessage = (caught: unknown) => {
  const message = errorMessage(caught)
  return /production_inward_ctns/i.test(message) ? MIGRATION_HINT : message
}

const findColumn = (header: string[], names: string[]) => {
  for (const name of names) {
    const index = header.findIndex((value) => value.trim().toLowerCase() === name)
    if (index >= 0) return index
  }
  return -1
}

function ProductForm({ form, setForm, onClose, onSave, editing }: {
  form: ProductFormState
  setForm: React.Dispatch<React.SetStateAction<ProductFormState>>
  onClose: () => void
  onSave: () => void
  editing: boolean
}) {
  const set = (key: keyof ProductFormState, value: any) => setForm((current) => ({ ...current, [key]: value }))
  return (
    <Modal title={editing ? 'Edit product' : 'New product'} onClose={onClose}>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        <Field label="Size category">
          <select className="field-input" value={form.size_category} onChange={(event) => set('size_category', event.target.value)}>
            {['NB', 'S', 'M', 'L', 'XL', 'XXL'].map((size) => <option key={size}>{size}</option>)}
          </select>
        </Field>
        <Field label="Product type">
          <select className="field-input" value={form.product_type} onChange={(event) => set('product_type', event.target.value)}>
            <option value="UNREGISTERED">UNREGISTERED</option>
            <option value="REGISTERED">REGISTERED</option>
          </select>
        </Field>
        <Field label="HS code">
          <input className="field-input" value={form.hs_code} onChange={(event) => set('hs_code', event.target.value)} />
        </Field>
        <Field label="Product name" className="col-span-2 md:col-span-3">
          <input className="field-input" value={form.product_name} onChange={(event) => set('product_name', event.target.value)} />
        </Field>
        <Field label="Diapers / pcs per bag">
          <input className="field-input" type="number" value={form.diapers_per_bag} onChange={(event) => set('diapers_per_bag', Number(event.target.value))} />
        </Field>
        <Field label="Bags per carton">
          <input className="field-input" type="number" value={form.bags_per_carton} onChange={(event) => set('bags_per_carton', Number(event.target.value))} />
        </Field>
        <Field label="Pcs per carton">
          <input className="field-input bg-slate-100" readOnly value={form.diapers_per_bag * form.bags_per_carton} />
        </Field>
        <Field label="Opening balance (ctns)">
          <input className="field-input" type="number" step="0.001" value={form.opening_stock_ctns} onChange={(event) => set('opening_stock_ctns', Number(event.target.value))} />
        </Field>
        <Field label="Production / Inward (ctns)">
          <input className="field-input" type="number" step="0.001" value={form.production_inward_ctns} onChange={(event) => set('production_inward_ctns', Number(event.target.value))} />
        </Field>
        <Field label="Per diaper rate">
          <input className="field-input" type="number" step="0.001" value={form.per_diaper_rate} onChange={(event) => set('per_diaper_rate', Number(event.target.value))} />
        </Field>
        <Field label="Per carton rate">
          <input className="field-input" type="number" step="0.01" value={form.per_carton_rate} onChange={(event) => set('per_carton_rate', Number(event.target.value))} />
        </Field>
        <Field label="Per bag rate">
          <input className="field-input" type="number" step="0.0001" value={form.per_bag_rate} onChange={(event) => set('per_bag_rate', Number(event.target.value))} />
        </Field>
      </div>
      <p className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
        Closing Balance = Opening Balance + Production/Inward − Issued/Dispatched. Each field is stored independently and never auto-adjusts the other.
      </p>
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={onSave}>Save product</Button>
      </div>
    </Modal>
  )
}

export function Products() {
  const { session, tables, version, bump, refreshStock } = useApp()
  const products = useRows<Product>(() => listRows(tables!.products, { order: 'product_name' }), [tables?.products, version])
  const ledger = useRows<LedgerRow>(() => listRows(tables!.ledger, { order: 'created_at', ascending: false }), [tables?.ledger, version])
  const [editing, setEditing] = useState<Product | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [form, setForm] = useState<ProductFormState>({ ...empty })
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [unitView, setUnitView] = useState<StockUnit>('carton')
  const [drafts, setDrafts] = useState<Record<string, { opening: number; inward: number }>>({})
  const [rawCell, setRawCell] = useState<{ id: string; field: StockField; value: string } | null>(null)
  const [savingStock, setSavingStock] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  // Issued quantities come straight from posted GDN line items, so the sheet
  // stays correct even after a GDN is edited or deleted.
  const issuedByProduct = useMemo(() => issuedMapFromLedger(ledger.rows), [ledger.rows])

  if (!tables || !session) return null
  const canCreate = hasPermission(session.user.role, session.user.permissions, 'products_customers', 'create')
  const canEdit = hasPermission(session.user.role, session.user.permissions, 'products_customers', 'edit')
  const canDelete = hasPermission(session.user.role, session.user.permissions, 'products_customers', 'delete')
  const unitOptions = stockUnitOptions(session.company.business_mode)
  const activeUnit = unitOptions.some((option) => option.key === unitView) ? unitView : 'carton'
  const activeUnitMeta = stockUnitOption(activeUnit, session.company.business_mode)
  const displayStock = (product: Product, cartons: number) => quantity(roundStock(toStockUnit(product, cartons, activeUnit)))
  const lowStockFor = (product: Product) => toStockUnit(product, lowStockCartons, activeUnit)
  const stockSchemaReady = products.rows.length === 0 || products.rows.some((row) => 'production_inward_ctns' in (row as any))

  const openNew = () => { if (!canCreate) return; setEditing(null); setForm({ ...empty }); setShowForm(true) }

  const openEdit = (product: Product) => {
    if (!canEdit) return
    setEditing(product)
    setForm({
      size_category: product.size_category,
      product_type: product.product_type,
      product_name: product.product_name,
      hs_code: product.hs_code,
      diapers_per_bag: Number(product.diapers_per_bag),
      bags_per_carton: Number(product.bags_per_carton),
      opening_stock_ctns: Number(product.opening_stock_ctns || 0),
      production_inward_ctns: Number(product.production_inward_ctns || 0),
      per_diaper_rate: Number(product.per_diaper_rate),
      per_carton_rate: Number(product.per_carton_rate),
      per_bag_rate: Number(product.per_bag_rate || 0),
    })
    setShowForm(true)
  }

  const save = async () => {
    setError(''); setNotice('')
    if (editing ? !canEdit : !canCreate) { setError('Permission denied'); return }
    if (!form.product_name.trim()) { setError('Product name is required'); return }
    const opening = roundStock(form.opening_stock_ctns)
    const inward = roundStock(form.production_inward_ctns)
    const issued = Number(issuedByProduct[editing?.id || ''] || 0)
    const closing = fgClosing(opening, inward, issued)
    const perCarton = Number(form.diapers_per_bag || 0) * Number(form.bags_per_carton || 0)
    const rates = deriveProductRates(form as any)
    const payload: any = {
      ...form,
      ...rates,
      opening_stock_ctns: opening,
      production_inward_ctns: inward,
      current_stock_ctns: closing,
      current_stock_pcs: roundStock(closing * perCarton),
    }
    try {
      if (editing) await updateRow(tables.products, editing.id, payload)
      else await insertRow(tables.products, payload)
      setNotice('Product saved')
      setShowForm(false)
      setDrafts((current) => {
        if (!editing) return current
        const next = { ...current }
        delete next[editing.id]
        return next
      })
      bump()
      products.reload()
      void refreshStock({ force: true, broadcast: true, persist: true })
    } catch (caught) {
      setError(stockErrorMessage(caught))
    }
  }

  const remove = async (product: Product) => {
    if (!window.confirm(`Delete ${product.product_name}?`)) return
    try {
      await deleteRow(tables.products, product.id)
      bump()
      products.reload()
      void refreshStock({ force: true, broadcast: true, persist: true })
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  const exportCsv = () => {
    downloadCsv('products_fg_stock_export.csv', [
      PRODUCT_EXPORT_COLUMNS,
      ...stockRows.map(({ product, opening, inward, issued, closing }) => [
        session.company.company_code,
        product.product_name,
        product.size_category,
        product.product_type,
        product.hs_code,
        product.diapers_per_bag,
        product.bags_per_carton,
        roundStock(opening),
        roundStock(inward),
        roundStock(issued),
        roundStock(closing),
        product.per_diaper_rate,
        product.per_carton_rate,
        product.per_bag_rate || 0,
      ]),
    ])
  }

  const importCsv = async (file: File) => {
    setError(''); setNotice('')
    try {
      const rows = parseCsv(await file.text())
      const [header, ...data] = rows
      if (!header?.length) throw new Error('The imported file is empty')
      const text = (row: string[], names: string[]) => {
        const index = findColumn(header, names)
        return index >= 0 ? String(row[index] ?? '').trim() : ''
      }
      const num = (row: string[], names: string[]) => {
        const value = Number(text(row, names).replace(/,/g, '') || 0)
        return Number.isFinite(value) ? value : 0
      }
      const existingByName = new Map(products.rows.map((product) => [product.product_name.trim().toLowerCase(), product]))
      const records = data.map((row) => ({
        size_category: (text(row, ['size_category']) || 'NB').toUpperCase(),
        product_type: (text(row, ['product_type']) || 'UNREGISTERED').toUpperCase() as 'REGISTERED' | 'UNREGISTERED',
        product_name: text(row, ['product_name']),
        hs_code: text(row, ['hs_code']) || '9619.0090',
        diapers_per_bag: num(row, ['diapers_per_bag']),
        bags_per_carton: num(row, ['bags_per_carton']),
        opening_stock_ctns: roundStock(num(row, ['opening_stock_ctns', 'opening_balance', 'opening'])),
        production_inward_ctns: roundStock(num(row, ['production_inward_ctns', 'production_inward', 'inward_ctns', 'inward'])),
        per_diaper_rate: num(row, ['per_diaper_rate']),
        per_carton_rate: num(row, ['per_carton_rate']),
        per_bag_rate: num(row, ['per_bag_rate']),
      })).map((record) => ({ ...record, ...deriveProductRates(record as any) })).filter((record) => record.product_name && record.diapers_per_bag > 0 && record.bags_per_carton > 0)
      if (!records.length) throw new Error('No valid product rows found')
      let created = 0
      let updated = 0
      for (const record of records) {
        const existing = existingByName.get(record.product_name.trim().toLowerCase())
        if (existing) {
          const issued = Number(issuedByProduct[existing.id] || 0)
          const closing = fgClosing(record.opening_stock_ctns, record.production_inward_ctns, issued)
          await updateRow(tables.products, existing.id, {
            ...record,
            current_stock_ctns: closing,
            current_stock_pcs: roundStock(closing * record.diapers_per_bag * record.bags_per_carton),
          })
          updated += 1
        } else {
          const closing = fgClosing(record.opening_stock_ctns, record.production_inward_ctns, 0)
          await insertRow(tables.products, {
            ...record,
            current_stock_ctns: closing,
            current_stock_pcs: roundStock(closing * record.diapers_per_bag * record.bags_per_carton),
          })
          created += 1
        }
      }
      setNotice(`FG stock import complete — ${created} created, ${updated} updated. Closing recalculated from Opening + Production/Inward − Issued.`)
      bump()
      products.reload()
      void refreshStock({ force: true, broadcast: true, persist: true })
    } catch (caught) {
      setError(stockErrorMessage(caught))
    }
  }

  const draftFor = (product: Product) => {
    const base = productStock(product, issuedByProduct)
    return drafts[product.id] || { opening: base.opening, inward: base.inward }
  }

  const beginEdit = (product: Product, field: StockField) => {
    if (!canEdit) return
    const draft = draftFor(product)
    const cartons = field === 'opening' ? draft.opening : draft.inward
    setRawCell({
      id: product.id,
      field,
      value: String(roundStock(toStockUnit(product, cartons, activeUnit))),
    })
  }

  const changeCell = (product: Product, field: StockField, raw: string) => {
    const cartons = fromStockUnit(product, Number(raw || 0), activeUnit)
    setRawCell({ id: product.id, field, value: raw })
    setDrafts((current) => ({ ...current, [product.id]: { ...draftFor(product), ...current[product.id], [field]: cartons } }))
  }

  const commitCell = async (product: Product) => {
    const draft = drafts[product.id]
    setRawCell(null)
    if (!draft) return
    const opening = roundStock(draft.opening)
    const inward = roundStock(draft.inward)
    const storedOpening = roundStock(Number(product.opening_stock_ctns || 0))
    const storedInward = roundStock(Number(product.production_inward_ctns || 0))
    if (opening === storedOpening && inward === storedInward) {
      setDrafts((current) => { const next = { ...current }; delete next[product.id]; return next })
      return
    }
    const issued = Number(issuedByProduct[product.id] || 0)
    const closing = fgClosing(opening, inward, issued)
    const perCarton = piecesPerCarton(product)
    try {
      setSavingStock(product.id)
      setError('')
      await updateRow(tables.products, product.id, {
        opening_stock_ctns: opening,
        production_inward_ctns: inward,
        current_stock_ctns: closing,
        current_stock_pcs: roundStock(closing * perCarton),
      })
      setDrafts((current) => { const next = { ...current }; delete next[product.id]; return next })
      setNotice(`${product.product_name}: Closing recalculated to ${displayStock(product, closing)} ${activeUnitMeta.short}`)
      bump()
      products.reload()
      void refreshStock({ force: true, broadcast: true, persist: true })
    } catch (caught) {
      setDrafts((current) => { const next = { ...current }; delete next[product.id]; return next })
      setError(stockErrorMessage(caught))
    } finally {
      setSavingStock('')
    }
  }

  const stockRows = products.rows.map((product) => {
    const draft = drafts[product.id]
    const base = productStock(product, issuedByProduct)
    const opening = draft ? roundStock(draft.opening) : base.opening
    const inward = draft ? roundStock(draft.inward) : base.inward
    const closing = fgClosing(opening, inward, base.issued)
    return {
      product,
      opening,
      inward,
      issued: base.issued,
      closing,
      low: toStockUnit(product, closing, activeUnit) < lowStockFor(product),
    }
  })
  const stockTotals = stockRows.reduce(
    (total, row) => ({
      opening: total.opening + toStockUnit(row.product, row.opening, activeUnit),
      inward: total.inward + toStockUnit(row.product, row.inward, activeUnit),
      issued: total.issued + toStockUnit(row.product, row.issued, activeUnit),
      closing: total.closing + toStockUnit(row.product, row.closing, activeUnit),
    }),
    { opening: 0, inward: 0, issued: 0, closing: 0 },
  )

  const editableInput = (product: Product, field: StockField, cartons: number) => {
    const active = rawCell?.id === product.id && rawCell.field === field
    const value = active ? rawCell.value : String(roundStock(toStockUnit(product, cartons, activeUnit)))
    return (
      <input
        className={`field-input w-24 px-1 py-1 text-right text-xs ${canEdit ? '' : 'bg-slate-50 text-slate-500'}`}
        type="number"
        step="0.001"
        min="0"
        inputMode="decimal"
        aria-label={`${field === 'opening' ? 'Opening balance' : 'Production inward'} for ${product.product_name}`}
        disabled={!canEdit || savingStock === product.id}
        value={value}
        onFocus={() => beginEdit(product, field)}
        onChange={(event) => changeCell(product, field, event.target.value)}
        onBlur={() => void commitCell(product)}
        onKeyDown={(event) => { if (event.key === 'Enter') (event.target as HTMLInputElement).blur() }}
      />
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Products / Finished Goods</h1>
          <p className="text-xs text-slate-500">Registered and unregistered product catalog with live FG stock. FG template: {businessModeLabel(session.company.business_mode)}.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => { const template = businessModeTemplate(session.company.business_mode); downloadCsv(template.name, template.rows) }}><Download className="h-3.5 w-3.5" /> Template</Button>
          <Button variant="secondary" onClick={exportCsv}><Download className="h-3.5 w-3.5" /> Export</Button>
          <Button variant="secondary" onClick={() => fileRef.current?.click()}><Upload className="h-3.5 w-3.5" /> Import CSV</Button>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(event) => { const file = event.target.files?.[0]; if (file) void importCsv(file); event.target.value = '' }}
          />
          {canCreate && <Button onClick={openNew}><Plus className="h-3.5 w-3.5" /> New product</Button>}
        </div>
      </div>
      {(error || products.error) && <Notice type="error">{error || products.error}</Notice>}
      {notice && <Notice type="success">{notice}</Notice>}
      {!stockSchemaReady && (
        <Notice type="warn">
          The live database is missing the <strong>production_inward_ctns</strong> column. Run{' '}
          <strong>supabase/erp/19_fg_stock_opening_inward_formula.sql</strong> once in the Supabase SQL Editor to store Opening and Production/Inward separately.
        </Notice>
      )}
      <Card
        title="Product / FG Stock Sheet"
        subtitle={`Single-unit ledger in ${activeUnitMeta.label.toLowerCase()}. Opening + Production/Inward − Issued/Dispatched = Closing.`}
        actions={
          <div className="flex flex-wrap gap-2" role="group" aria-label="FG stock unit view">
            {unitOptions.map((option) => (
              <Button
                key={option.key}
                variant={activeUnit === option.key ? 'primary' : 'secondary'}
                aria-pressed={activeUnit === option.key}
                onClick={() => setUnitView(option.key)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        }
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
          <span>Showing every balance strictly in <strong className="text-slate-900">{activeUnitMeta.short}</strong>. Toggle units above to recalculate the ledger.</span>
          <span>Opening &amp; Production/Inward editable · Issued auto-synced from posted GDNs</span>
        </div>
        <div className="app-scroll overflow-x-auto">
          <table className="w-full min-w-[1000px] text-left text-xs">
            <thead className="table-head">
              <tr>
                <th className="px-3 py-2">Product</th>
                <th className="px-3 py-2">Size</th>
                <th className="px-3 py-2 text-right">Packing</th>
                <th className="px-3 py-2 text-right">Opening ({activeUnitMeta.short})</th>
                <th className="px-3 py-2 text-right">Production / Inward ({activeUnitMeta.short})</th>
                <th className="px-3 py-2 text-right">Issued / Dispatched ({activeUnitMeta.short})</th>
                <th className="px-3 py-2 text-right">Closing / Current ({activeUnitMeta.short})</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {stockRows.map(({ product, opening, inward, issued, closing, low }) => (
                <tr key={product.id} className="table-row">
                  <td className="px-3 py-2">
                    <span className="font-medium text-slate-800">{product.product_name}</span>
                    <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-500">{product.product_type}</span>
                  </td>
                  <td className="px-3 py-2 font-semibold">{product.size_category}</td>
                  <td className="px-3 py-2 text-right text-slate-500">{quantity(piecesPerCarton(product))} pcs/ctn</td>
                  <td className="px-3 py-2 text-right">{editableInput(product, 'opening', opening)}</td>
                  <td className="px-3 py-2 text-right text-emerald-700">{editableInput(product, 'inward', inward)}</td>
                  <td className="px-3 py-2 text-right text-amber-700">{displayStock(product, issued)}</td>
                  <td className={`px-3 py-2 text-right font-bold ${low ? 'text-red-600' : 'text-emerald-700'}`}>{displayStock(product, closing)}</td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex justify-end gap-1">
                      {canEdit && <Button variant="ghost" onClick={() => openEdit(product)} aria-label={`Edit ${product.product_name}`}><Pencil className="h-3.5 w-3.5" /></Button>}
                      {canDelete && <Button variant="ghost" onClick={() => void remove(product)} aria-label={`Delete ${product.product_name}`}><Trash2 className="h-3.5 w-3.5 text-red-600" /></Button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
            {stockRows.length > 0 && (
              <tfoot>
                <tr className="border-t border-slate-200 bg-slate-50 font-bold text-slate-800">
                  <td className="px-3 py-2" colSpan={3}>Total ({activeUnitMeta.short})</td>
                  <td className="px-3 py-2 text-right">{quantity(stockTotals.opening)}</td>
                  <td className="px-3 py-2 text-right text-emerald-700">{quantity(stockTotals.inward)}</td>
                  <td className="px-3 py-2 text-right text-amber-700">{quantity(stockTotals.issued)}</td>
                  <td className="px-3 py-2 text-right text-emerald-700">{quantity(stockTotals.closing)}</td>
                  <td className="px-3 py-2" />
                </tr>
              </tfoot>
            )}
          </table>
          {!products.loading && products.rows.length === 0 && <p className="p-6 text-center text-xs text-slate-500">No products yet.</p>}
        </div>
        <p className="mt-2 text-[11px] text-slate-500">
          Import accepts <strong>production_inward_ctns</strong> (or <em>production_inward / inward_ctns</em>) and <strong>opening_stock_ctns</strong>. Issued/Closing in an uploaded export are recalculated automatically from posted GDNs. Template columns: {PRODUCT_TEMPLATE_COLUMNS.join(', ')}.
        </p>
      </Card>

      {showForm && (
        <ProductForm form={form} setForm={setForm} onClose={() => setShowForm(false)} onSave={() => void save()} editing={Boolean(editing)} />
      )}
    </div>
  )
}
