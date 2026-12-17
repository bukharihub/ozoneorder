import type { Product } from './types'
import { piecesPerCarton, bagsPerCarton } from './stock'

export type RateBasis = 'piece' | 'carton' | 'bag'

const round = (value: number, decimals = 6) => {
  const factor = 10 ** decimals
  return Math.round((Number(value || 0) + Number.EPSILON) * factor) / factor
}

export const deriveProductRates = (product: Pick<Product, 'diapers_per_bag' | 'bags_per_carton' | 'pcs_per_carton' | 'per_diaper_rate' | 'per_carton_rate' | 'per_bag_rate'>) => {
  const pcs = piecesPerCarton(product as Product) || (Number(product.diapers_per_bag || 0) * Number(product.bags_per_carton || 0))
  const bags = bagsPerCarton(product as Product) || Number(product.bags_per_carton || 0)
  const pcsPerBag = Number(product.diapers_per_bag || 0)

  let piece = Number(product.per_diaper_rate || 0)
  let carton = Number(product.per_carton_rate || 0)
  let bag = Number(product.per_bag_rate || 0)

  if (piece <= 0 && carton > 0 && pcs > 0) piece = carton / pcs
  if (piece <= 0 && bag > 0 && pcsPerBag > 0) piece = bag / pcsPerBag
  if (carton <= 0 && piece > 0 && pcs > 0) carton = piece * pcs
  if (carton <= 0 && bag > 0 && bags > 0) carton = bag * bags
  if (bag <= 0 && piece > 0 && pcsPerBag > 0) bag = piece * pcsPerBag
  if (bag <= 0 && carton > 0 && bags > 0) bag = carton / bags

  return {
    per_diaper_rate: round(piece, 6),
    per_carton_rate: round(carton, 2),
    per_bag_rate: round(bag, 4),
  }
}

export const rateForBasis = (product: Product, basis: RateBasis) => {
  const rates = deriveProductRates(product)
  if (basis === 'carton') return rates.per_carton_rate
  if (basis === 'bag') return rates.per_bag_rate
  return rates.per_diaper_rate
}

export const salesOrderRate = (product: Product, registrationStatus?: string | null) => {
  // Registered customers are priced carton-wise; unregistered are priced piece-wise.
  return registrationStatus === 'Register' ? rateForBasis(product, 'carton') : rateForBasis(product, 'piece')
}
