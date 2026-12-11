import type { Product } from './types'

export type StockUnit = 'carton' | 'piece' | 'bag'

export interface StockUnitOption {
  key: StockUnit
  label: string
  short: string
}

const CARTON: StockUnitOption = { key: 'carton', label: 'Carton-wise', short: 'Ctns' }
const PIECE: StockUnitOption = { key: 'piece', label: 'Piece-wise', short: 'Pcs' }
const BAG: StockUnitOption = { key: 'bag', label: 'Bag-wise', short: 'Bags' }

/**
 * Unit views are driven by the active company's business mode. Diaper
 * manufacturing exposes cartons, pieces and bags; trading / distribution /
 * industrial companies use the primary carton + piece views.
 */
export const stockUnitOptions = (businessMode?: string | null): StockUnitOption[] => {
  if (businessMode === 'DIAPER_MANUFACTURING') return [CARTON, PIECE, BAG]
  return [CARTON, PIECE]
}

export const stockUnitOption = (unit: StockUnit, businessMode?: string | null): StockUnitOption =>
  stockUnitOptions(businessMode).find((option) => option.key === unit) || CARTON

export const piecesPerCarton = (product: Product): number => {
  const direct = Number(product?.pcs_per_carton || 0)
  if (direct > 0) return direct
  return Number(product?.diapers_per_bag || 0) * Number(product?.bags_per_carton || 0)
}

export const bagsPerCarton = (product: Product): number => Number(product?.bags_per_carton || 0)

/** Round a carton quantity to the 3-decimal precision stored by the ERP tables. */
export const roundStock = (value: number): number => {
  const number = Number(value || 0)
  if (!Number.isFinite(number)) return 0
  return Math.round(number * 1000) / 1000
}

/** Convert a carton quantity into the selected display unit. */
export const toStockUnit = (product: Product, cartons: number, unit: StockUnit): number => {
  const value = Number(cartons || 0)
  if (unit === 'piece') return value * piecesPerCarton(product)
  if (unit === 'bag') return value * bagsPerCarton(product)
  return value
}

/** Convert a quantity entered in the selected unit back into cartons. */
export const fromStockUnit = (product: Product, value: number, unit: StockUnit): number => {
  const number = Number(value || 0)
  if (unit === 'piece') {
    const factor = piecesPerCarton(product)
    return factor > 0 ? roundStock(number / factor) : 0
  }
  if (unit === 'bag') {
    const factor = bagsPerCarton(product)
    return factor > 0 ? roundStock(number / factor) : 0
  }
  return roundStock(number)
}

export const lowStockCartons = 100
