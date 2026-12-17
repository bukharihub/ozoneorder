export const BUSINESS_MODES = [
  {
    code: 'DIAPER_MANUFACTURING',
    label: 'Diaper & Hygiene Manufacturing',
    templateName: 'diaper_fg_template.csv',
    sample: ['NB', 'UNREGISTERED', 'OZONE SO FIT-NB 50*8', '9619.0090', 50, 8, 250, 0, 11.65, 4660, 582.5],
  },
  {
    code: 'WHOLESALE_DISTRIBUTION',
    label: 'FMCG / Wholesale & Distributor Trading',
    templateName: 'wholesale_fg_template.csv',
    sample: ['M', 'UNREGISTERED', 'PREMIUM RICE 5KG', '1006.3000', 5, 10, 300, 0, 95, 4750, 475],
  },
  {
    code: 'PVT_LTD_INDUSTRIAL',
    label: 'Private Limited Industrial / Factory Supply',
    templateName: 'industrial_fg_template.csv',
    sample: ['L', 'REGISTERED', 'INDUSTRIAL BEARING 6204', '8482.1000', 1, 20, 180, 0, 142.5, 2850, 142.5],
  },
  {
    code: 'SOLE_PROPRIETOR_TRADING',
    label: 'Sole Proprietor Commercial Trading',
    templateName: 'trading_fg_template.csv',
    sample: ['S', 'UNREGISTERED', 'A4 COPY PAPER 500 SHEETS', '4802.5500', 1, 10, 240, 0, 420, 4200, 420],
  },
] as const

export type BusinessMode = (typeof BUSINESS_MODES)[number]['code']

/**
 * Product / FG Stock template columns. Opening and Production/Inward are both
 * editable inputs; Closing is always derived as Opening + Inward − Issued.
 */
export const PRODUCT_TEMPLATE_COLUMNS = [
  'size_category',
  'product_type',
  'product_name',
  'hs_code',
  'diapers_per_bag',
  'bags_per_carton',
  'opening_stock_ctns',
  'production_inward_ctns',
  'per_diaper_rate',
  'per_carton_rate',
  'per_bag_rate',
]

/** Export mirrors the FG Stock Sheet: Opening, Production/Inward, Issued and Closing. */
export const PRODUCT_EXPORT_COLUMNS = [
  'company_code',
  'product_name',
  'size_category',
  'product_type',
  'hs_code',
  'diapers_per_bag',
  'bags_per_carton',
  'opening_stock_ctns',
  'production_inward_ctns',
  'issued_dispatched_ctns',
  'closing_stock_ctns',
  'per_diaper_rate',
  'per_carton_rate',
  'per_bag_rate',
]

export const isBusinessMode = (value: unknown): value is BusinessMode =>
  typeof value === 'string' && BUSINESS_MODES.some((mode) => mode.code === value)

export const businessModeLabel = (value?: string | null) =>
  BUSINESS_MODES.find((mode) => mode.code === value)?.label || value || 'Not configured'

export const businessModeTemplate = (mode?: string | null) => {
  const selected = BUSINESS_MODES.find((item) => item.code === mode) || BUSINESS_MODES[0]
  return {
    name: selected.templateName,
    rows: [PRODUCT_TEMPLATE_COLUMNS, [...selected.sample]],
  }
}
