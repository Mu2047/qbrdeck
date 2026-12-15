import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

// Checkout eligibility and effective-plan display for the subscription
// lifecycle fix. EXECUTABLE: hasLivePaidSubscription, getEffectivePlan,
// POST /api/billing/checkout and GET /api/subscription (Clerk, Prisma, the
// workspace resolver and Stripe mocked — no database, no Stripe call).
// SOURCE-CONTRACT: the server-rendered billing and dashboard pages.

const mocks = vi.hoisted(() => ({
  auth:                     vi.fn(),
  getWorkspaceMembership:   vi.fn(),
  userFindUnique:           vi.fn(),
  subscriptionFindUnique:   vi.fn(),
  createOrRetrieveCustomer: vi.fn(),
  sessionsCreate:           vi.fn(),
  pricesRetrieve:           vi.fn(),
}))

vi.mock('@clerk/nextjs/server', () => ({ auth: mocks.auth }))
vi.mock('@/lib/workspace', () => ({ getWorkspaceMembership: mocks.getWorkspaceMembership }))
vi.mock('@/lib/prisma', () => {
  const subscription = { findUnique: mocks.subscriptionFindUnique, createMany: async () => ({ count: 0 }) }
  return {
    prisma: {
      user: { findUnique: mocks.userFindUnique },
      subscription,
      // Checkout runs under the Workspace row lock (no open sessions, no Stripe subscriptions here).
      $transaction: async (fn: (tx: any) => unknown) => fn({ $queryRaw: async () => [], subscription }),
    },
  }
})
vi.mock('@/lib/stripe', () => ({
  stripe: {
    checkout:      { sessions: { create: mocks.sessionsCreate, list: async () => ({ data: [], has_more: false }) } },
    subscriptions: { list: async () => ({ data: [], has_more: false }) },
    prices:        { retrieve: mocks.pricesRetrieve },
  },
  createOrRetrieveCustomer: mocks.createOrRetrieveCustomer,
}))

import { POST as checkout } from '@/app/api/billing/checkout/route'
import { GET as getSubscription } from '@/app/api/subscription/route'
import { hasLivePaidSubscription } from '@/lib/billing/checkout-request'
import { getEffectivePlan, type SubscriptionAccess } from '@/lib/subscription-access'

function readSourceLF(rel: string): string {
  return readFileSync(join(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n')
}

const PRICE_ENV = {
  STRIPE_PRICE_SOLO:   'price_live_solo',
  STRIPE_PRICE_GROWTH: 'price_live_growth',
  STRIPE_PRICE_AGENCY: 'price_live_agency',
}
const ENV_KEYS = [
  ...Object.keys(PRICE_ENV),
  ...['SOLO', 'GROWTH', 'AGENCY'].flatMap(p => ['USD', 'GMD', 'XOF'].map(c => `STRIPE_PRICE_${p}_${c}`)),
]
const savedEnv: Record<string, string | undefined> = {}

// The stuck production row, exactly as the read-only query returned it.
const STALE_SOLO_EXPIRED = {
  plan: 'SOLO', status: 'incomplete_expired', stripeStatus: 'incomplete_expired',
  stripeSubscriptionId: 'sub_1UbXouQZ9Ibszi228SdjLf4h',
}

function guardRow(plan: string, stripeStatus: string | null, stripeSubscriptionId: string | null = 'sub_1', status = stripeStatus ?? 'active') {
  return { plan, status, stripeStatus, stripeSubscriptionId }
}

function accessRow(plan: string, stripeStatus: string | null, extra: Partial<SubscriptionAccess> = {}): SubscriptionAccess {
  return { plan: plan as any, status: stripeStatus ?? 'active', stripeStatus, pastDueAt: null, graceEndsAt: null, cancelAtPeriodEnd: false, ...extra }
}

function request(body: unknown) {
  const origin = 'https://qbrdeck.misecuretechsolutions.com'
  const { host } = new URL(origin)
  const url = 'http://localhost:3000/api/billing/checkout'
  return { json: async () => body, url, nextUrl: new URL(url), headers: new Headers({ origin, host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https' }) } as any
}

async function callCheckout(body: unknown) {
  const res = await checkout(request(body))
  return { status: res.status, data: await res.json() }
}

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k] }
  Object.assign(process.env, PRICE_ENV)
  vi.stubEnv('VERCEL_ENV', undefined)
  vi.stubEnv('VERCEL_URL', undefined)
  vi.stubEnv('VERCEL_BRANCH_URL', undefined)
  vi.stubEnv('BILLING_PREVIEW_REGIONS', undefined)
  vi.stubEnv('BILLING_PRODUCTION_REGIONS', undefined)

  mocks.auth.mockReturnValue({ userId: 'clerk_owner' })
  mocks.getWorkspaceMembership.mockResolvedValue({ workspaceId: 'ws_active', role: 'OWNER' })
  mocks.userFindUnique.mockResolvedValue({ id: 'u1', email: 'owner@example.com', name: 'Owner' })
  mocks.createOrRetrieveCustomer.mockResolvedValue('cus_VcnNJrsBVcOmVf')
  mocks.sessionsCreate.mockResolvedValue({ url: 'https://checkout.example/session' })
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  vi.clearAllMocks()
})

describe('hasLivePaidSubscription — checkout eligibility', () => {
  it('stale SOLO with incomplete_expired (the production row) permits a new Checkout', () => {
    expect(hasLivePaidSubscription(STALE_SOLO_EXPIRED)).toBe(false)
  })

  it.each(['SOLO', 'GROWTH', 'AGENCY'])('stale %s with canceled permits a new Checkout', (plan) => {
    expect(hasLivePaidSubscription(guardRow(plan, 'canceled'))).toBe(false)
  })

  it('a terminal legacy `status` is honoured when stripeStatus is missing', () => {
    expect(hasLivePaidSubscription(guardRow('SOLO', null, 'sub_1', 'canceled'))).toBe(false)
  })

  it('a pending incomplete subscription stays protected from duplicate Checkout', () => {
    expect(hasLivePaidSubscription(guardRow('FREE', 'incomplete'))).toBe(true)
    expect(hasLivePaidSubscription(guardRow('SOLO', 'incomplete'))).toBe(true)
  })

  it.each(['active', 'trialing', 'past_due', 'unpaid', 'paused'])('a %s paid subscription still rejects duplicate Checkout', (status) => {
    expect(hasLivePaidSubscription(guardRow('GROWTH', status))).toBe(true)
  })

  it('unknown or missing statuses fail safe for a paid plan', () => {
    expect(hasLivePaidSubscription(guardRow('SOLO', 'some_future_status'))).toBe(true)
    expect(hasLivePaidSubscription(guardRow('SOLO', null, 'sub_1', ''))).toBe(true)
    expect(hasLivePaidSubscription(guardRow('AGENCY', null, null, 'active'))).toBe(true)
  })

  it('a Free workspace that never subscribed can check out; no row can check out', () => {
    expect(hasLivePaidSubscription(guardRow('FREE', null, null, 'active'))).toBe(false)
    expect(hasLivePaidSubscription(null)).toBe(false)
  })
})

describe('getEffectivePlan — display', () => {
  it('stale SOLO with incomplete_expired displays FREE', () => {
    expect(getEffectivePlan(accessRow('SOLO', 'incomplete_expired'))).toBe('FREE')
  })

  it('an active subscription — including one scheduled to cancel — keeps its paid plan', () => {
    expect(getEffectivePlan(accessRow('GROWTH', 'active'))).toBe('GROWTH')
    expect(getEffectivePlan(accessRow('SOLO', 'active', { cancelAtPeriodEnd: true }))).toBe('SOLO')
  })
})

describe('POST /api/billing/checkout with the lifecycle guard', () => {
  it('stale SOLO + incomplete_expired: Growth checkout is created on the existing customer', async () => {
    mocks.subscriptionFindUnique.mockResolvedValue(STALE_SOLO_EXPIRED)
    const { status, data } = await callCheckout({ plan: 'GROWTH', region: 'GLOBAL', currency: 'USD' })
    expect(status).toBe(200)
    expect(data.url).toBe('https://checkout.example/session')
    expect(mocks.sessionsCreate.mock.calls[0][0]).toMatchObject({
      customer: 'cus_VcnNJrsBVcOmVf',
      line_items: [{ price: 'price_live_growth', quantity: 1 }],
      mode: 'subscription',
    })
  })

  it('canceled subscription: a new checkout is allowed', async () => {
    mocks.subscriptionFindUnique.mockResolvedValue({ plan: 'FREE', status: 'canceled', stripeStatus: 'canceled', stripeSubscriptionId: null })
    expect((await callCheckout({ plan: 'SOLO', region: 'GLOBAL', currency: 'USD' })).status).toBe(200)
  })

  it.each([
    ['active Solo',        guardRow('SOLO', 'active')],
    ['pending incomplete', guardRow('FREE', 'incomplete')],
    ['past_due Growth',    guardRow('GROWTH', 'past_due')],
  ])('%s: duplicate checkout is rejected 409 before any Stripe call', async (_label, row) => {
    mocks.subscriptionFindUnique.mockResolvedValue(row)
    const { status, data } = await callCheckout({ plan: 'AGENCY', region: 'GLOBAL', currency: 'USD' })
    expect(status).toBe(409)
    expect(data.code).toBe('SUBSCRIPTION_EXISTS')
    expect(mocks.createOrRetrieveCustomer).not.toHaveBeenCalled()
    expect(mocks.sessionsCreate).not.toHaveBeenCalled()
  })

  it.each([
    ['GM', 'GMD'],
    ['XOF_ZONE', 'XOF'],
  ])('regional availability gate intact: %s/%s is still refused for a now-eligible workspace', async (region, currency) => {
    mocks.subscriptionFindUnique.mockResolvedValue(STALE_SOLO_EXPIRED)
    const { status } = await callCheckout({ plan: 'SOLO', region, currency })
    expect(status).toBe(400)
    expect(mocks.sessionsCreate).not.toHaveBeenCalled()
  })
})

describe('GET /api/subscription reports the effective plan', () => {
  function membershipWith(sub: Record<string, any>) {
    return { workspaceId: 'ws_active', role: 'OWNER', subscription: { qbrCount: 1, exportCount: 0, pastDueAt: null, graceEndsAt: null, cancelAtPeriodEnd: false, ...sub } }
  }

  it('stale SOLO + incomplete_expired → FREE (Settings shows Free and its upgrade path)', async () => {
    mocks.getWorkspaceMembership.mockResolvedValue(membershipWith(STALE_SOLO_EXPIRED))
    const data = await (await getSubscription()).json()
    expect(data.subscription.plan).toBe('FREE')
  })

  it('active Growth → GROWTH', async () => {
    mocks.getWorkspaceMembership.mockResolvedValue(membershipWith({ plan: 'GROWTH', status: 'active', stripeStatus: 'active' }))
    const data = await (await getSubscription()).json()
    expect(data.subscription.plan).toBe('GROWTH')
  })
})

describe('billing and dashboard pages (SOURCE-CONTRACT)', () => {
  const billing   = readSourceLF('app/(app)/dashboard/billing/page.tsx')
  const dashboard = readSourceLF('app/(app)/dashboard/(gated)/page.tsx')

  it('billing shows the canonical effective plan, not the stored plan', () => {
    expect(billing).toMatch(/const currentPlan = \(accessSub \? getEffectivePlan\(accessSub\) : 'FREE'\) as PlanKey/)
    expect(billing).not.toMatch(/ctx\.subscription\?\.plan/)
  })

  it('Free purchase buttons return once the guard clears (Owner, no live paid subscription)', () => {
    expect(billing).toMatch(/const canStartCheckout = canManageBilling && !hasPaidSub\n/)
    expect(billing).toMatch(/\{canStartCheckout \? \(\n\s*<BillingButton planKey=\{planKey\}/)
  })

  it('an active paid subscription keeps Manage Subscription (Portal)', () => {
    expect(billing).toContain('{canManageBilling && sub?.stripeSubscriptionId && (')
    expect(billing).toContain('<BillingButton planKey="MANAGE" isCurrent={false} />')
  })

  it('dashboard "Current plan" uses the effective plan', () => {
    expect(dashboard).toMatch(/const plan = accessSub \? getEffectivePlan\(accessSub\) : 'FREE'/)
    expect(dashboard).not.toMatch(/const plan = ctx\.subscription\?\.plan/)
  })
})
