/** Basis points of tax for each class. */
export const RATES = { standard: 2000, reduced: 500, zero: 0 };

/** The tax on `amount` cents, rounded half up to a cent. */
export function taxOn(amount, taxClass = 'standard') {
  if (!(taxClass in RATES)) throw new Error(`unknown tax class: ${taxClass}`);
  return Math.floor((amount * RATES[taxClass] + 5000) / 10_000);
}
