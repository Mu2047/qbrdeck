import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { formatRegionalPrice, PAID_PLANS } from '@/lib/billing/regional-prices'
import { REGIONS, type BillingRegion } from '@/lib/billing/regions'

const BILLING_REGIONS = Object.keys(REGIONS) as BillingRegion[]

// Pricing card "price + /month" layout (public pricing + authenticated Billing).
//  - EXECUTABLE: the canonical price strings that drive the long-price rule.
//  - SOURCE-CONTRACT: both card components read as text (no component render
//    harness in this repo; see marketing-region-toggle.test.ts).
//
// Regression: Intl output holds only non-breaking spaces (XOF "55 000 F CFA"),
// so two inline spans had no break point and /month overflowed the card.

function readSourceLF(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf-8').replace(/\r\n/g, '\n')
}

const toggle  = readSourceLF('app/(marketing)/pricing-region-toggle.tsx')
const billing = readSourceLF('app/(app)/dashboard/billing/page.tsx')

describe('long-price threshold (EXECUTABLE)', () => {
  it('only XOF prices exceed 8 characters; USD and GMD stay at full size', () => {
    for (const region of BILLING_REGIONS) {
      for (const plan of PAID_PLANS) {
        const price = formatRegionalPrice(plan, region)
        expect(price.length > 8, `${region}/${plan} "${price}"`).toBe(region === 'XOF_ZONE')
      }
    }
  })

  it('the XOF price has no ordinary breakable space', () => {
    expect(formatRegionalPrice('AGENCY', 'XOF_ZONE')).not.toMatch(/ /)
  })
})

describe.each([
  ['public pricing', toggle, 'text-4xl', 'text-3xl sm:text-4xl lg:text-2xl'],
  ['billing',        billing, 'text-3xl', 'text-2xl lg:text-3xl xl:text-2xl'],
])('%s card price (SOURCE-CONTRACT)', (_name, source, shortSize, longSize) => {
  it('wraps /month below the price instead of overflowing', () => {
    expect(source).toMatch(/<div className="mb-[56] flex flex-wrap items-baseline">/)
    expect(source).toContain('<span className={`${size} font-bold text-navy-800 whitespace-nowrap`}>{price}</span>')
    expect(source).toContain('<span className="text-gray-400 text-sm">/month</span>')
  })

  it('keeps the original size for short prices and steps long ones down', () => {
    expect(source).toContain(`const size = price.length > 8 ? '${longSize}' : '${shortSize}'`)
  })

  it('has no leftover inline price + /month pair', () => {
    expect(source.match(/\/month<\/span>/g)).toHaveLength(1)
  })
})

describe('grids', () => {
  it('billing uses two columns until xl beside the fixed sidebar', () => {
    expect(billing).toContain('<div className="grid md:grid-cols-2 xl:grid-cols-4 gap-4">')
  })

  it('public pricing fits four cards: one column, two at md, four at lg', () => {
    expect(toggle).toContain('<div className="grid md:grid-cols-2 lg:grid-cols-4 gap-6">')
  })
})
