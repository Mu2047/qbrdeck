import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { PLAN_LIMITS } from '@/lib/limits'
import { formatPrice } from '@/lib/billing/format-price'

// Source-contract tests: they read the marketing page and the in-app
// billing page as plain text and regex-match against them. They do NOT
// render the pages, do NOT connect to a database, and do NOT exercise
// Stripe checkout — this repo has no DB/route-execution test framework
// (see tests/generate-qbr-route.test.ts and tests/saved-qbr-route.test.ts
// for the same precedent). These tests guard the v1.0 launch-blocking
// commercial-copy corrections: no paid-plan free-trial promise, Solo's
// real 20-QBR/month limit, no advertised-but-unimplemented Agency
// "Custom AI tone" feature, and paid-plan CTAs that read "Get started"
// without implying a free/trial paid plan.

function readSourceLF(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf-8').replace(/\r\n/g, '\n')
}

const marketingSource = readSourceLF('app/(marketing)/page.tsx')
const billingSource   = readSourceLF('app/(app)/dashboard/billing/page.tsx')

describe('marketing page — no paid-plan free-trial promise', () => {
  it('does not claim a 14-day free trial', () => {
    expect(marketingSource).not.toMatch(/14-day free trial/i)
  })

  it('does not offer a "Start free trial" CTA on any paid plan card', () => {
    expect(marketingSource).not.toMatch(/Start free trial/i)
  })
})

describe('marketing page — Solo QBR limit is truthfully advertised', () => {
  it('does not claim Unlimited QBRs for Solo', () => {
    const soloBlock = marketingSource.match(/name: 'Solo'[\s\S]*?\},/)?.[0] ?? ''
    expect(soloBlock).not.toMatch(/Unlimited QBRs/)
  })

  it('states the real 20 QBRs per month limit for Solo', () => {
    const soloBlock = marketingSource.match(/name: 'Solo'[\s\S]*?\},/)?.[0] ?? ''
    expect(soloBlock).toMatch(/20 QBRs per month/)
  })
})

describe('marketing page — no Custom AI tone promise', () => {
  it('does not advertise Custom AI tone anywhere', () => {
    expect(marketingSource).not.toMatch(/Custom AI tone/i)
  })
})

describe('marketing page — Growth branding wording matches implemented terminology', () => {
  it('uses White-label branding, not Custom branding, for Growth', () => {
    const growthBlock = marketingSource.match(/name: 'Growth'[\s\S]*?\},/)?.[0] ?? ''
    expect(growthBlock).toMatch(/White-label branding/)
    expect(growthBlock).not.toMatch(/Custom branding/)
  })
})

describe('marketing page — paid-plan CTAs read "Get started" with no free/trial implication', () => {
  const soloBlock   = marketingSource.match(/name: 'Solo'[\s\S]*?\},/)?.[0] ?? ''
  const growthBlock = marketingSource.match(/name: 'Growth'[\s\S]*?\},/)?.[0] ?? ''
  const agencyBlock = marketingSource.match(/name: 'Agency'[\s\S]*?\},/)?.[0] ?? ''

  it('Solo CTA is not "Start free trial"', () => {
    expect(soloBlock).not.toMatch(/Start free trial/i)
  })

  it('Growth CTA is not "Start free trial"', () => {
    expect(growthBlock).not.toMatch(/Start free trial/i)
  })

  it('Agency CTA is not "Contact us"', () => {
    expect(agencyBlock).not.toMatch(/Contact us/)
  })

  it('no paid-plan CTA uses "Get started free"', () => {
    expect(soloBlock).not.toMatch(/Get started free/i)
    expect(growthBlock).not.toMatch(/Get started free/i)
    expect(agencyBlock).not.toMatch(/Get started free/i)
  })

  it('every paid-plan CTA is exactly "Get started"', () => {
    expect(soloBlock).toMatch(/cta: 'Get started',/)
    expect(growthBlock).toMatch(/cta: 'Get started',/)
    expect(agencyBlock).toMatch(/cta: 'Get started',/)
  })
})

describe('billing page — no Custom AI tone promise', () => {
  it('does not push a Custom AI tone feature for any plan', () => {
    expect(billingSource).not.toMatch(/Custom AI tone/i)
  })
})

describe('marketing page — prices come from the canonical pricing config', () => {
  it('renders each price through formatRegionalPrice (in PricingRegionToggle), not a local amount', () => {
    const toggleSource = readSourceLF('app/(marketing)/pricing-region-toggle.tsx')
    expect(marketingSource).toContain("import { PricingRegionToggle, type MarketingPlan } from './pricing-region-toggle'")
    expect(toggleSource).toContain("import { formatRegionalPrice, type PaidPlan } from '@/lib/billing/regional-prices'")
    expect(toggleSource).toContain('{formatRegionalPrice(plan.key, shown)}')
    for (const src of [marketingSource, toggleSource]) {
      expect(src).not.toMatch(/price:\s*\d+/)
      expect(src).not.toContain('${plan.price}')
    }
  })

  it('each plan card is keyed to its canonical paid plan', () => {
    expect(marketingSource).toMatch(/key: 'SOLO',\s*name: 'Solo'/)
    expect(marketingSource).toMatch(/key: 'GROWTH',\s*name: 'Growth'/)
    expect(marketingSource).toMatch(/key: 'AGENCY',\s*name: 'Agency'/)
  })
})

describe('marketing page — Free plan card', () => {
  const freeBlock   = marketingSource.match(/name: 'Free'[\s\S]*?\},/)?.[0] ?? ''
  const toggleSrc   = readSourceLF('app/(marketing)/pricing-region-toggle.tsx')
  const plansStart  = marketingSource.indexOf('const PLANS: MarketingPlan[] = [')

  it('is the first plan, before Solo, Growth and Agency', () => {
    expect(marketingSource.slice(plansStart)).toMatch(/^const PLANS: MarketingPlan\[\] = \[\n  \{\n    key: 'FREE',\n    name: 'Free',/)
    const order = ["name: 'Free'", "name: 'Solo'", "name: 'Growth'", "name: 'Agency'"].map(n => marketingSource.indexOf(n))
    expect(order.every(i => i > plansStart)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('advertises the canonical PLAN_LIMITS.FREE entitlements', () => {
    const l = PLAN_LIMITS.FREE
    expect(freeBlock).toContain(
      `features: ['${l.clients} clients', '${l.qbrsPerMonth} QBRs per month', '${l.exportPackagesPerMonth} exports per month', 'Browser preview', 'QBR Deck platform branding', 'Single user'],`,
    )
    expect(l.teamSeats).toBe(1)
    expect(l.whiteLabel).toBe(false)
  })

  it('uses "Get started free", is not highlighted, and links to /sign-up like every card', () => {
    expect(freeBlock).toContain("cta: 'Get started free',")
    expect(freeBlock).toContain('popular: false,')
    expect(toggleSrc).toContain('<Link href="/sign-up" className=')
  })

  it('Growth stays the only Most popular plan', () => {
    expect(marketingSource.match(/popular: true/g)).toHaveLength(1)
    expect(marketingSource.match(/name: 'Growth'[\s\S]*?\},/)?.[0]).toContain('popular: true,')
  })

  it('Free is $0 in every region (never a regional price)', () => {
    expect(toggleSrc).toContain("{plan.key === 'FREE'\n              ? <MonthlyPrice price={formatPrice(0, 'USD')} />")
    expect(formatPrice(0, 'USD')).toBe('$0')
  })
})

describe('marketing page — Agency lists every canonical Agency feature', () => {
  const agencyBlock = marketingSource.match(/name: 'Agency'[\s\S]*?\},/)?.[0] ?? ''

  it.each([
    'Unlimited clients',
    'Unlimited QBRs',
    'Unlimited exports',
    'Unlimited team members',
    'White-label branding',
    'Advanced analytics',
    'Priority support',
  ])('Agency lists "%s"', feature => {
    expect(agencyBlock).toContain(`'${feature}'`)
  })
})
