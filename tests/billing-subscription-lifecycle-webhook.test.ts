import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// EXECUTABLE tests for the subscription lifecycle fix in the Stripe webhook:
// an unpaid `incomplete` first subscription grants no paid plan, and
// `incomplete_expired` on the CURRENT subscription ends it like a deletion.
// Stripe, Prisma and Resend are mocked — no database, no Stripe call, no email.
// The Subscription row is an in-memory object so the conditional updateMany
// guard behaves as it would against a real row.

const mocks = vi.hoisted(() => ({
  constructEvent:         vi.fn(),
  subscriptionsRetrieve:  vi.fn(),
  subscriptionsList:      vi.fn(),
  customersRetrieve:      vi.fn(),
  stripeEventFindUnique:  vi.fn(),
  stripeEventUpsert:      vi.fn(),
  stripeEventUpdate:      vi.fn(),
  subscriptionFindUnique: vi.fn(),
  subscriptionUpdate:     vi.fn(),
  subscriptionUpsert:     vi.fn(),
  subscriptionUpdateMany: vi.fn(),
  subscriptionCreate:     vi.fn(),
  workspaceFindUnique:    vi.fn(),
  resendSend:             vi.fn(),
}))

vi.mock('@/lib/stripe', () => ({
  stripe: {
    webhooks:      { constructEvent: mocks.constructEvent },
    subscriptions: { retrieve: mocks.subscriptionsRetrieve, list: mocks.subscriptionsList },
    customers:     { retrieve: mocks.customersRetrieve },
  },
}))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    stripeEvent:  { findUnique: mocks.stripeEventFindUnique, upsert: mocks.stripeEventUpsert, update: mocks.stripeEventUpdate },
    subscription: {
      findUnique: mocks.subscriptionFindUnique,
      update:     mocks.subscriptionUpdate,
      upsert:     mocks.subscriptionUpsert,
      updateMany: mocks.subscriptionUpdateMany,
      create:     mocks.subscriptionCreate,
    },
    workspace:    { findUnique: mocks.workspaceFindUnique },
  },
}))
vi.mock('resend', () => ({
  Resend: class { emails = { send: mocks.resendSend } },
}))

import { POST } from '@/app/api/webhooks/stripe/route'
import { hasPaidAccess, getEffectivePlan, type SubscriptionAccess } from '@/lib/subscription-access'
import { hasLivePaidSubscription } from '@/lib/billing/checkout-request'

const PRICE_ENV: Record<string, string> = {
  STRIPE_PRICE_SOLO:       'price_usd_solo',
  STRIPE_PRICE_GROWTH:     'price_usd_growth',
  STRIPE_PRICE_AGENCY:     'price_usd_agency',
  STRIPE_PRICE_SOLO_GMD:   'price_gmd_solo',
  STRIPE_PRICE_GROWTH_GMD: 'price_gmd_growth',
  STRIPE_PRICE_AGENCY_GMD: 'price_gmd_agency',
  STRIPE_PRICE_SOLO_XOF:   'price_xof_solo',
  STRIPE_PRICE_GROWTH_XOF: 'price_xof_growth',
  STRIPE_PRICE_AGENCY_XOF: 'price_xof_agency',
}
const ENV_KEYS = [...Object.keys(PRICE_ENV), 'STRIPE_PRICE_SOLO_USD', 'STRIPE_PRICE_GROWTH_USD', 'STRIPE_PRICE_AGENCY_USD']
const savedEnv: Record<string, string | undefined> = {}

// The production incident's real ids (read-only Stripe + DB inspection, 2026-12-12).
const SUB_EXPIRED = 'sub_1UbXouQZ9Ibszi228SdjLf4h'
const SUB_NEW     = 'sub_new_paid'

function subscription(
  priceId: string | undefined,
  status: string,
  overrides: { id?: string; created?: number; cancel_at_period_end?: boolean } = {},
) {
  return {
    id:       overrides.id ?? 'sub_1',
    customer: 'cus_1',
    status,
    created:  overrides.created ?? 1_690_000_000,
    cancel_at_period_end: overrides.cancel_at_period_end ?? false,
    current_period_start: 1_700_000_000,
    current_period_end:   1_702_592_000,
    items: { data: priceId ? [{ price: { id: priceId } }] : [] },
  }
}

let stripeState: Map<string, any>
let stored: Record<string, any> | null

// A Free workspace that has never subscribed.
function freeRow(overrides: Record<string, any> = {}) {
  return {
    workspaceId: 'ws_1', stripeCustomerId: 'cus_1', stripeSubscriptionId: null, stripePriceId: null,
    plan: 'FREE', status: 'active', stripeStatus: null, qbrCount: 2, exportCount: 1,
    periodStart: new Date(0), stripeCurrentPeriodStart: null, pastDueAt: null, graceEndsAt: null,
    cancelAtPeriodEnd: false,
    ...overrides,
  }
}

function paidRow(overrides: Record<string, any> = {}) {
  return freeRow({ stripeSubscriptionId: 'sub_1', stripePriceId: 'price_usd_solo', plan: 'SOLO', status: 'active', stripeStatus: 'active', ...overrides })
}

function deliver(event: { id: string; type: string; object: any }) {
  const obj = event.object
  if (typeof obj?.id === 'string' && obj.id.startsWith('sub_') && !stripeState.has(obj.id)) {
    stripeState.set(obj.id, obj)
  }
  mocks.constructEvent.mockReturnValue({ id: event.id, type: event.type, data: { object: obj } })
  const req = { text: async () => '{}', headers: { get: () => 'sig' } } as any
  return POST(req)
}

function lastEventStatus() {
  return mocks.stripeEventUpdate.mock.calls.at(-1)?.[0].data.status
}

function writes() {
  return mocks.subscriptionUpdateMany.mock.calls.map(c => c[0])
}

function expectNoSubscriptionWrite() {
  expect(mocks.subscriptionUpdateMany).not.toHaveBeenCalled()
  expect(mocks.subscriptionUpdate).not.toHaveBeenCalled()
  expect(mocks.subscriptionUpsert).not.toHaveBeenCalled()
  expect(mocks.subscriptionCreate).not.toHaveBeenCalled()
}

function access(): SubscriptionAccess {
  const r = stored!
  return { plan: r.plan, status: r.status, stripeStatus: r.stripeStatus, pastDueAt: r.pastDueAt, graceEndsAt: r.graceEndsAt, cancelAtPeriodEnd: r.cancelAtPeriodEnd ?? false }
}

function guard() {
  const r = stored!
  return hasLivePaidSubscription({ plan: r.plan, status: r.status, stripeStatus: r.stripeStatus, stripeSubscriptionId: r.stripeSubscriptionId })
}

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k] }
  Object.assign(process.env, PRICE_ENV)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})

  stripeState = new Map()
  stored = freeRow()

  mocks.stripeEventFindUnique.mockResolvedValue(null)
  mocks.subscriptionFindUnique.mockImplementation(async ({ where }: any) => {
    if (where.stripeCustomerId) return stored ? { workspaceId: stored.workspaceId } : null
    return stored ? { ...stored } : null
  })
  mocks.customersRetrieve.mockResolvedValue({ id: 'cus_1', metadata: { workspaceId: 'ws_1' } })
  mocks.subscriptionUpdateMany.mockImplementation(async ({ where, data }: any) => {
    if (!stored || stored.workspaceId !== where.workspaceId) return { count: 0 }
    if ((stored.stripeSubscriptionId ?? null) !== (where.stripeSubscriptionId ?? null)) return { count: 0 }
    stored = { ...stored, ...data }
    return { count: 1 }
  })
  mocks.subscriptionCreate.mockImplementation(async ({ data }: any) => { stored = { ...data }; return stored })
  mocks.subscriptionsRetrieve.mockImplementation(async (id: string) => {
    const sub = stripeState.get(id)
    if (!sub) throw Object.assign(new Error(`No such subscription: '${id}'`), { code: 'resource_missing', statusCode: 404 })
    return sub
  })
  mocks.subscriptionsList.mockResolvedValue({ data: [], has_more: false })
  mocks.workspaceFindUnique.mockResolvedValue({ members: [{ user: { email: 'owner@example.com' } }] })
  mocks.resendSend.mockResolvedValue({})
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('incomplete first checkout — no premature paid entitlement', () => {
  it('customer.subscription.created (incomplete) records the subscription but writes plan FREE', async () => {
    const res = await deliver({ id: 'evt_c', type: 'customer.subscription.created', object: subscription('price_usd_solo', 'incomplete') })
    expect(res.status).toBe(200)
    expect(lastEventStatus()).toBe('PROCESSED')
    expect(writes()).toHaveLength(1)
    expect(stored).toMatchObject({ plan: 'FREE', status: 'incomplete', stripeStatus: 'incomplete', stripeSubscriptionId: 'sub_1', stripePriceId: 'price_usd_solo' })
    expect(hasPaidAccess(access())).toBe(false)
    expect(getEffectivePlan(access())).toBe('FREE')
  })

  it('the pending incomplete subscription still blocks a duplicate Checkout', async () => {
    await deliver({ id: 'evt_c', type: 'customer.subscription.created', object: subscription('price_usd_solo', 'incomplete') })
    expect(guard()).toBe(true)
  })

  it('checkout.session.completed for an incomplete subscription on a new row creates it as FREE', async () => {
    stored = null
    stripeState.set('sub_1', subscription('price_usd_growth', 'incomplete'))
    const res = await deliver({ id: 'evt_co', type: 'checkout.session.completed', object: { customer: 'cus_1', subscription: 'sub_1', metadata: { workspaceId: 'ws_1' } } })
    expect(res.status).toBe(200)
    expect(mocks.subscriptionCreate.mock.calls[0][0].data).toMatchObject({ plan: 'FREE', status: 'incomplete', stripeSubscriptionId: 'sub_1' })
  })

  it('payment completing (incomplete → active, same subscription) grants the paid plan', async () => {
    await deliver({ id: 'evt_c', type: 'customer.subscription.created', object: subscription('price_usd_solo', 'incomplete') })
    stripeState.set('sub_1', subscription('price_usd_solo', 'active'))
    const res = await deliver({ id: 'evt_u', type: 'customer.subscription.updated', object: stripeState.get('sub_1') })
    expect(res.status).toBe(200)
    expect(stored).toMatchObject({ plan: 'SOLO', stripeStatus: 'active', stripeSubscriptionId: 'sub_1' })
    expect(getEffectivePlan(access())).toBe('SOLO')
    expect(guard()).toBe(true)
  })
})

describe('incomplete_expired is terminal for the current subscription', () => {
  it('production incident replay: created (incomplete) then updated (incomplete_expired) → FREE, Checkout allowed again', async () => {
    const created = subscription('price_usd_solo', 'incomplete', { id: SUB_EXPIRED })
    await deliver({ id: 'evt_1UbXowQZ9Ibszi22vFtu4E06', type: 'customer.subscription.created', object: created })

    stripeState.set(SUB_EXPIRED, subscription('price_usd_solo', 'incomplete_expired', { id: SUB_EXPIRED }))
    const res = await deliver({ id: 'evt_1UbtMfQZ9Ibszi22VEODWYPW', type: 'customer.subscription.updated', object: stripeState.get(SUB_EXPIRED) })

    expect(res.status).toBe(200)
    expect(lastEventStatus()).toBe('PROCESSED')
    const end = writes().at(-1)!
    expect(end.where).toEqual({ workspaceId: 'ws_1', stripeSubscriptionId: SUB_EXPIRED })
    expect(end.data).toMatchObject({ plan: 'FREE', status: 'incomplete_expired', stripeStatus: 'incomplete_expired', stripeSubscriptionId: null })
    expect(end.data).not.toHaveProperty('stripePriceId')
    expect(getEffectivePlan(access())).toBe('FREE')
    expect(guard()).toBe(false)
  })

  it('a stale SOLO row (the stuck production row) is ended by its incomplete_expired event', async () => {
    stored = paidRow({ stripeSubscriptionId: SUB_EXPIRED, plan: 'SOLO', status: 'incomplete', stripeStatus: 'incomplete' })
    stripeState.set(SUB_EXPIRED, subscription('price_usd_solo', 'incomplete_expired', { id: SUB_EXPIRED }))
    await deliver({ id: 'evt_exp', type: 'customer.subscription.updated', object: stripeState.get(SUB_EXPIRED) })
    expect(stored).toMatchObject({ plan: 'FREE', stripeSubscriptionId: null, stripeStatus: 'incomplete_expired' })
  })

  it('a newer live subscription is adopted instead of passing through FREE', async () => {
    stored = paidRow({ stripeSubscriptionId: SUB_EXPIRED, plan: 'FREE', status: 'incomplete', stripeStatus: 'incomplete' })
    stripeState.set(SUB_EXPIRED, subscription('price_usd_solo', 'incomplete_expired', { id: SUB_EXPIRED, created: 1000 }))
    mocks.subscriptionsList.mockResolvedValue({ data: [subscription('price_usd_growth', 'active', { id: SUB_NEW, created: 2000 })], has_more: false })
    await deliver({ id: 'evt_exp_adopt', type: 'customer.subscription.updated', object: stripeState.get(SUB_EXPIRED) })
    expect(writes()).toHaveLength(1)
    expect(stored).toMatchObject({ plan: 'GROWTH', stripeSubscriptionId: SUB_NEW, stripeStatus: 'active' })
  })

  it('customer.subscription.updated with canceled for the current subscription also ends it (deleted then no-ops)', async () => {
    stored = paidRow()
    stripeState.set('sub_1', subscription('price_usd_solo', 'canceled'))
    await deliver({ id: 'evt_upd_cancel', type: 'customer.subscription.updated', object: stripeState.get('sub_1') })
    expect(stored).toMatchObject({ plan: 'FREE', status: 'canceled', stripeSubscriptionId: null })

    const del = await deliver({ id: 'evt_del_after', type: 'customer.subscription.deleted', object: stripeState.get('sub_1') })
    expect(del.status).toBe(200)
    expect(writes()).toHaveLength(1)
  })

  it('customer.subscription.deleted behaviour is unchanged: FREE, canceled, id cleared, Price kept', async () => {
    stored = paidRow()
    await deliver({ id: 'evt_del', type: 'customer.subscription.deleted', object: subscription('price_usd_solo', 'canceled') })
    expect(writes()[0].data).toEqual({
      plan: 'FREE', status: 'canceled', stripeStatus: 'canceled', stripeSubscriptionId: null,
      cancelAtPeriodEnd: false, pastDueAt: null, graceEndsAt: null,
    })
    expect(stored!.stripePriceId).toBe('price_usd_solo')
    expect(guard()).toBe(false)
  })
})

describe('replacement and stale terminal events', () => {
  it('a new active subscription replaces the expired stored one (with usage reset)', async () => {
    stored = paidRow({ stripeSubscriptionId: SUB_EXPIRED, plan: 'SOLO', status: 'incomplete_expired', stripeStatus: 'incomplete_expired', qbrCount: 5 })
    stripeState.set(SUB_EXPIRED, subscription('price_usd_solo', 'incomplete_expired', { id: SUB_EXPIRED, created: 1000 }))
    stripeState.set(SUB_NEW, subscription('price_usd_growth', 'active', { id: SUB_NEW, created: 2000 }))

    const res = await deliver({ id: 'evt_new', type: 'customer.subscription.created', object: stripeState.get(SUB_NEW) })
    expect(res.status).toBe(200)
    expect(writes()[0].where).toEqual({ workspaceId: 'ws_1', stripeSubscriptionId: SUB_EXPIRED })
    expect(stored).toMatchObject({ plan: 'GROWTH', stripeSubscriptionId: SUB_NEW, stripeStatus: 'active', qbrCount: 0 })
  })

  it('checkout.session.completed for the new subscription also replaces the expired one', async () => {
    stored = paidRow({ stripeSubscriptionId: SUB_EXPIRED, plan: 'SOLO', status: 'incomplete_expired', stripeStatus: 'incomplete_expired' })
    stripeState.set(SUB_EXPIRED, subscription('price_usd_solo', 'incomplete_expired', { id: SUB_EXPIRED, created: 1000 }))
    stripeState.set(SUB_NEW, subscription('price_usd_agency', 'active', { id: SUB_NEW, created: 2000 }))
    await deliver({ id: 'evt_co_new', type: 'checkout.session.completed', object: { customer: 'cus_1', subscription: SUB_NEW, metadata: { workspaceId: 'ws_1' } } })
    expect(stored).toMatchObject({ plan: 'AGENCY', stripeSubscriptionId: SUB_NEW })
  })

  it('a pending incomplete new subscription does not displace a stored one', async () => {
    stored = paidRow({ stripeSubscriptionId: SUB_EXPIRED, plan: 'FREE', status: 'incomplete_expired', stripeStatus: 'incomplete_expired' })
    stripeState.set(SUB_NEW, subscription('price_usd_growth', 'incomplete', { id: SUB_NEW, created: 2000 }))
    await deliver({ id: 'evt_pending', type: 'customer.subscription.created', object: stripeState.get(SUB_NEW) })
    expectNoSubscriptionWrite()
  })

  it.each([
    ['customer.subscription.updated', 'incomplete_expired'],
    ['customer.subscription.updated', 'canceled'],
    ['customer.subscription.deleted', 'canceled'],
  ])('a delayed %s (%s) for an OLD subscription cannot downgrade the newer active one', async (type, status) => {
    stored = paidRow({ stripeSubscriptionId: SUB_NEW, plan: 'GROWTH', stripePriceId: 'price_usd_growth' })
    stripeState.set(SUB_NEW, subscription('price_usd_growth', 'active', { id: SUB_NEW, created: 2000 }))
    stripeState.set(SUB_EXPIRED, subscription('price_usd_solo', status, { id: SUB_EXPIRED, created: 1000 }))

    const res = await deliver({ id: `evt_old_${type}_${status}`, type, object: stripeState.get(SUB_EXPIRED) })
    expect(res.status).toBe(200)
    expect(lastEventStatus()).toBe('PROCESSED')
    expectNoSubscriptionWrite()
    expect(stored).toMatchObject({ plan: 'GROWTH', stripeSubscriptionId: SUB_NEW })
  })

  it('a delayed checkout for the expired subscription cannot touch the newer active one', async () => {
    stored = paidRow({ stripeSubscriptionId: SUB_NEW, plan: 'GROWTH' })
    stripeState.set(SUB_NEW, subscription('price_usd_growth', 'active', { id: SUB_NEW, created: 2000 }))
    stripeState.set(SUB_EXPIRED, subscription('price_usd_solo', 'incomplete_expired', { id: SUB_EXPIRED, created: 1000 }))
    await deliver({ id: 'evt_old_co', type: 'checkout.session.completed', object: { customer: 'cus_1', subscription: SUB_EXPIRED, metadata: { workspaceId: 'ws_1' } } })
    expectNoSubscriptionWrite()
  })

  it('checkout.session.completed for an already-expired subscription with no row records nothing', async () => {
    stored = null
    stripeState.set(SUB_EXPIRED, subscription('price_usd_solo', 'incomplete_expired', { id: SUB_EXPIRED }))
    const res = await deliver({ id: 'evt_co_dead', type: 'checkout.session.completed', object: { customer: 'cus_1', subscription: SUB_EXPIRED, metadata: { workspaceId: 'ws_1' } } })
    expect(res.status).toBe(200)
    expectNoSubscriptionWrite()
  })
})

describe('idempotency and fail-closed behaviour', () => {
  it('a duplicate incomplete_expired event (same id) is idempotent; a new id for it changes nothing', async () => {
    stored = paidRow({ stripeSubscriptionId: SUB_EXPIRED, plan: 'FREE', status: 'incomplete', stripeStatus: 'incomplete' })
    stripeState.set(SUB_EXPIRED, subscription('price_usd_solo', 'incomplete_expired', { id: SUB_EXPIRED }))
    await deliver({ id: 'evt_exp_1', type: 'customer.subscription.updated', object: stripeState.get(SUB_EXPIRED) })
    expect(writes()).toHaveLength(1)

    mocks.stripeEventFindUnique.mockResolvedValueOnce({ status: 'PROCESSED' })
    const same = await deliver({ id: 'evt_exp_1', type: 'customer.subscription.updated', object: stripeState.get(SUB_EXPIRED) })
    expect(await same.json()).toEqual({ received: true, idempotent: true })

    const other = await deliver({ id: 'evt_exp_2', type: 'customer.subscription.updated', object: stripeState.get(SUB_EXPIRED) })
    expect(other.status).toBe(200)
    expect(writes()).toHaveLength(1)
    expect(stored).toMatchObject({ plan: 'FREE', stripeSubscriptionId: null })
  })

  it.each(['incomplete', 'active'])('an unknown Price ID still fails closed when the status is %s', async (status) => {
    const res = await deliver({ id: `evt_unknown_${status}`, type: 'customer.subscription.created', object: subscription('price_not_configured', status) })
    expect(res.status).toBe(500)
    expect(lastEventStatus()).toBe('FAILED')
    expectNoSubscriptionWrite()
  })

  it('an unrecognized Stripe status fails closed — event FAILED, stored plan kept', async () => {
    stored = paidRow()
    stripeState.set('sub_1', subscription('price_usd_solo', 'some_future_status'))
    const res = await deliver({ id: 'evt_weird', type: 'customer.subscription.updated', object: stripeState.get('sub_1') })
    expect(res.status).toBe(500)
    expect(mocks.stripeEventUpdate.mock.calls.at(-1)?.[0].data.errorMessage).toMatch(/Unrecognized Stripe subscription status/)
    expectNoSubscriptionWrite()
    expect(stored).toMatchObject({ plan: 'SOLO' })
  })
})

describe('existing paid statuses are preserved', () => {
  it('scheduled cancellation keeps the plan and access until the subscription actually ends', async () => {
    stored = paidRow()
    stripeState.set('sub_1', subscription('price_usd_solo', 'active', { cancel_at_period_end: true }))
    await deliver({ id: 'evt_sched', type: 'customer.subscription.updated', object: stripeState.get('sub_1') })
    expect(stored).toMatchObject({ plan: 'SOLO', cancelAtPeriodEnd: true, stripeSubscriptionId: 'sub_1' })
    expect(hasPaidAccess(access())).toBe(true)
    expect(guard()).toBe(true)

    await deliver({ id: 'evt_sched_end', type: 'customer.subscription.deleted', object: subscription('price_usd_solo', 'canceled') })
    expect(stored).toMatchObject({ plan: 'FREE', cancelAtPeriodEnd: false, stripeSubscriptionId: null })
  })

  it.each(['trialing', 'past_due', 'unpaid', 'paused'])('%s keeps the Price plan as before', async (status) => {
    stored = paidRow()
    stripeState.set('sub_1', subscription('price_usd_growth', status))
    const res = await deliver({ id: `evt_${status}`, type: 'customer.subscription.updated', object: stripeState.get('sub_1') })
    expect(res.status).toBe(200)
    expect(stored).toMatchObject({ plan: 'GROWTH', stripeStatus: status, stripeSubscriptionId: 'sub_1' })
    expect(guard()).toBe(true)
  })
})

describe('usage counter integrity', () => {
  const USAGE = { qbrCount: 2, exportCount: 1, periodStart: new Date(0) }

  function expectUsageKept() {
    expect(stored).toMatchObject(USAGE)
    for (const w of writes()) {
      expect(w.data).not.toHaveProperty('qbrCount')
      expect(w.data).not.toHaveProperty('exportCount')
      expect(w.data).not.toHaveProperty('periodStart')
    }
  }

  function paidInvoice(subId = 'sub_1') {
    return { id: 'in_1', object: 'invoice', customer: 'cus_1', billing_reason: 'subscription_create', status: 'paid', subscription: subId }
  }

  it('starting an unpaid Checkout (incomplete) does not reset usage', async () => {
    stored = freeRow(USAGE)
    await deliver({ id: 'evt_inc', type: 'customer.subscription.created', object: subscription('price_usd_solo', 'incomplete') })
    expect(stored).toMatchObject({ plan: 'FREE', stripeSubscriptionId: 'sub_1' })
    expectUsageKept()
  })

  it('abandoning it (incomplete_expired) does not reset usage either', async () => {
    stored = freeRow(USAGE)
    await deliver({ id: 'evt_inc', type: 'customer.subscription.created', object: subscription('price_usd_solo', 'incomplete') })
    stripeState.set('sub_1', subscription('price_usd_solo', 'incomplete_expired'))
    await deliver({ id: 'evt_exp', type: 'customer.subscription.updated', object: stripeState.get('sub_1') })
    expect(stored).toMatchObject({ plan: 'FREE', stripeSubscriptionId: null })
    expectUsageKept()
  })

  it('duplicate incomplete events (new event ids) do not reset usage', async () => {
    stored = freeRow(USAGE)
    const inc = subscription('price_usd_solo', 'incomplete')
    await deliver({ id: 'evt_inc_1', type: 'customer.subscription.created', object: inc })
    await deliver({ id: 'evt_inc_2', type: 'customer.subscription.updated', object: inc })
    expectUsageKept()
  })

  it.each([
    ['subscription.updated first, then invoice.paid', ['customer.subscription.updated', 'invoice.paid']],
    ['invoice.paid first, then subscription.updated', ['invoice.paid', 'customer.subscription.updated']],
    ['checkout.session.completed, then subscription.updated', ['checkout.session.completed', 'customer.subscription.updated']],
  ])('first payment (%s): plan converges to SOLO and usage resets exactly once', async (_label, order) => {
    stored = freeRow(USAGE)
    await deliver({ id: 'evt_inc', type: 'customer.subscription.created', object: subscription('price_usd_solo', 'incomplete') })
    stripeState.set('sub_1', subscription('price_usd_solo', 'active'))

    const resets: number[] = []
    for (const [i, type] of order.entries()) {
      stored = { ...stored!, qbrCount: 2 }   // usage between events is kept unless reset
      const object = type === 'invoice.paid' ? paidInvoice()
        : type === 'checkout.session.completed' ? { customer: 'cus_1', subscription: 'sub_1', metadata: { workspaceId: 'ws_1' } }
        : stripeState.get('sub_1')
      const res = await deliver({ id: `evt_pay_${i}`, type, object })
      expect(res.status).toBe(200)
      if (stored!.qbrCount === 0) resets.push(i)
    }

    expect(resets).toHaveLength(1)
    expect(stored).toMatchObject({ plan: 'SOLO', stripeStatus: 'active', stripeSubscriptionId: 'sub_1' })
    expect(getEffectivePlan(access())).toBe('SOLO')
  })

  it('a Portal upgrade on the same subscription (Solo → Growth) keeps usage history', async () => {
    stored = paidRow(USAGE)
    stripeState.set('sub_1', subscription('price_usd_growth', 'active'))
    await deliver({ id: 'evt_upgrade', type: 'customer.subscription.updated', object: stripeState.get('sub_1') })
    expect(stored).toMatchObject({ plan: 'GROWTH' })
    expectUsageKept()
  })

  it('a renewal still resets usage through invoice.paid when the billing period changes (unchanged)', async () => {
    stored = paidRow({ ...USAGE, stripeCurrentPeriodStart: new Date(1_600_000_000_000) })
    stripeState.set('sub_1', subscription('price_usd_solo', 'active'))
    await deliver({ id: 'evt_renew', type: 'invoice.paid', object: paidInvoice() })
    expect(stored).toMatchObject({ qbrCount: 0, exportCount: 0, plan: 'SOLO' })
  })

  it('a new paid subscription replacing an ended one still starts fresh usage (unchanged)', async () => {
    stored = freeRow({ ...USAGE, stripeSubscriptionId: null, status: 'canceled', stripeStatus: 'canceled' })
    stripeState.set(SUB_NEW, subscription('price_usd_growth', 'active', { id: SUB_NEW, created: 2000 }))
    await deliver({ id: 'evt_new_paid', type: 'customer.subscription.created', object: stripeState.get(SUB_NEW) })
    expect(stored).toMatchObject({ plan: 'GROWTH', qbrCount: 0, exportCount: 0 })
  })
})

describe('USD, GMD and XOF follow identical lifecycle rules', () => {
  it.each([
    ['USD', 'price_usd_solo',   'SOLO'],
    ['GMD', 'price_gmd_growth', 'GROWTH'],
    ['XOF', 'price_xof_agency', 'AGENCY'],
  ])('%s: incomplete → FREE; incomplete_expired → FREE, Price kept, Checkout allowed; new paid subscription → %s', async (_cur, priceId, plan) => {
    await deliver({ id: `evt_${priceId}_c`, type: 'customer.subscription.created', object: subscription(priceId, 'incomplete', { created: 1000 }) })
    expect(stored).toMatchObject({ plan: 'FREE', stripePriceId: priceId })
    expect(guard()).toBe(true)

    stripeState.set('sub_1', subscription(priceId, 'incomplete_expired', { created: 1000 }))
    await deliver({ id: `evt_${priceId}_x`, type: 'customer.subscription.updated', object: stripeState.get('sub_1') })
    expect(stored).toMatchObject({ plan: 'FREE', stripeSubscriptionId: null, stripePriceId: priceId })
    expect(guard()).toBe(false)

    stripeState.set('sub_2', subscription(priceId, 'active', { id: 'sub_2', created: 2000 }))
    await deliver({ id: `evt_${priceId}_n`, type: 'customer.subscription.created', object: stripeState.get('sub_2') })
    expect(stored).toMatchObject({ plan, stripeSubscriptionId: 'sub_2', stripeStatus: 'active' })
    expect(guard()).toBe(true)
  })
})
