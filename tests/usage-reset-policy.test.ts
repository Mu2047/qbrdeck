import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// USAGE RESET POLICY
//   FREE            → resets when a new calendar month starts
//   SOLO            → resets once per Stripe billing period, at renewal
//   GROWTH / AGENCY → unlimited (counters still follow the billing period)
//
// EXECUTABLE: the real webhook, generate-qbr, export and /api/subscription code
// run against ONE in-memory Subscription row. Clerk, Prisma and Stripe are
// mocked. Generation and export are stopped right after the quota step (the
// workspace lookup fails), so no AI call or file is ever produced.

const mocks = vi.hoisted(() => ({
  row:    null as any,
  sub:    null as any,   // Stripe's current copy of the subscription
  events: new Map<string, { status: string }>(),
  seq:    0,
  other:  [] as string[],   // writes to anything but the Subscription row
}))

vi.mock('@clerk/nextjs/server', () => ({ auth: () => ({ userId: 'clerk_owner' }) }))
vi.mock('@/lib/workspace', () => ({
  getWorkspaceMembership: vi.fn(async () => ({ workspaceId: 'ws_a', userId: 'u1', role: 'OWNER', subscription: mocks.row && { ...mocks.row } })),
}))
// Never reached: the export is stopped before it renders anything.
vi.mock('@/lib/export-pdf',  () => ({ generatePDF:  vi.fn() }))
vi.mock('@/lib/export-pptx', () => ({ generatePPTX: vi.fn() }))
vi.mock('@/lib/stripe', () => ({
  stripe: {
    webhooks:      { constructEvent: (body: string) => JSON.parse(body) },
    subscriptions: { retrieve: vi.fn(async () => mocks.sub), list: vi.fn(async () => ({ data: [], has_more: false })) },
    checkout:      { sessions: { list: vi.fn(async () => ({ data: [], has_more: false })) } },
  },
}))
vi.mock('@/lib/prisma', () => {
  const apply = (data: any) => {
    const next = { ...mocks.row }
    for (const [k, v] of Object.entries<any>(data)) {
      next[k] = v?.increment !== undefined ? next[k] + v.increment : v?.decrement !== undefined ? next[k] - v.decrement : v
    }
    mocks.row = next
    return next
  }
  const subscription = {
    findUnique: vi.fn(async () => mocks.row && { ...mocks.row }),
    update:     vi.fn(async ({ data }: any) => apply(data)),
    updateMany: vi.fn(async ({ where, data }: any) => {
      if ((mocks.row.stripeSubscriptionId ?? null) !== (where.stripeSubscriptionId ?? null)) return { count: 0 }
      apply(data)
      return { count: 1 }
    }),
  }
  const recordOther = (name: string) => vi.fn(async () => { mocks.other.push(name) })
  const prisma: any = {
    subscription,
    stripeEvent: {
      findUnique: vi.fn(async ({ where }: any) => mocks.events.get(where.stripeEventId) ?? null),
      create:     vi.fn(async ({ data }: any) => { mocks.events.set(data.stripeEventId, { status: data.status }) }),
      updateMany: vi.fn(async ({ where, data }: any) => { mocks.events.set(where.stripeEventId, { ...mocks.events.get(where.stripeEventId), ...data }); return { count: 1 } }),
    },
    client:      { findFirst: vi.fn(async () => ({ id: 'client_1', name: 'Acme' })) },
    qBR:         {
      findFirst:  vi.fn(async () => ({ id: 'qbr_new', status: 'GENERATED', slides: [{}], client: { id: 'client_1', name: 'Acme' } })),
      update:     recordOther('qBR.update'), delete: recordOther('qBR.delete'), deleteMany: recordOther('qBR.deleteMany'),
    },
    exportEvent: { deleteMany: recordOther('exportEvent.deleteMany') },
    workspace:   { findUnique: vi.fn(async () => { throw new Error('stop after the quota step') }) },
  }
  prisma.$transaction = async (fn: (t: any) => unknown) => fn({ ...prisma, $queryRaw: async () => [] })
  return { prisma }
})

import { POST as webhook } from '@/app/api/webhooks/stripe/route'
import { POST as generate } from '@/app/api/generate-qbr/route'
import { GET as getSubscription } from '@/app/api/subscription/route'
import { performQbrExport, ExportLimitError } from '@/lib/qbr-export'
import { getWorkspaceMembership } from '@/lib/workspace'

const PRICES: Record<string, string> = {
  STRIPE_PRICE_SOLO: 'usd_solo', STRIPE_PRICE_GROWTH: 'usd_growth', STRIPE_PRICE_AGENCY: 'usd_agency',
  STRIPE_PRICE_SOLO_GMD: 'gmd_solo', STRIPE_PRICE_GROWTH_GMD: 'gmd_growth', STRIPE_PRICE_AGENCY_GMD: 'gmd_agency',
  STRIPE_PRICE_SOLO_XOF: 'xof_solo', STRIPE_PRICE_GROWTH_XOF: 'xof_growth', STRIPE_PRICE_AGENCY_XOF: 'xof_agency',
}

const NOV_10 = new Date('2026-11-10T12:00:00Z')
const DEC_10 = new Date('2026-12-10T12:00:00Z')
const JAN_10 = new Date('2027-01-10T12:00:00Z')
const at  = (iso: string) => vi.setSystemTime(new Date(`${iso}T12:00:00Z`))
const sec = (d: Date) => d.getTime() / 1000

function stripeSub(price: string, start: Date, end: Date, status = 'active', extra: Record<string, any> = {}) {
  mocks.sub = {
    id: 'sub_1', customer: 'cus_1', status, created: sec(NOV_10), cancel_at_period_end: false,
    current_period_start: sec(start), current_period_end: sec(end), items: { data: [{ price: { id: price } }] }, metadata: {}, ...extra,
  }
}

function setRow(overrides: Record<string, any> = {}) {
  mocks.row = {
    workspaceId: 'ws_a', stripeCustomerId: 'cus_1', stripeSubscriptionId: null, stripePriceId: null, plan: 'FREE',
    status: 'active', stripeStatus: null, qbrCount: 0, exportCount: 0, exportedQbrIds: '[]', periodStart: NOV_10,
    stripeCurrentPeriodStart: null, pastDueAt: null, graceEndsAt: null, cancelAtPeriodEnd: false, ...overrides,
  }
}

// A workspace subscribed on 10 November with some usage in that period.
function subscribed(plan: string, price: string, qbrCount: number, overrides: Record<string, any> = {}) {
  setRow({ plan, stripePriceId: price, stripeSubscriptionId: 'sub_1', stripeStatus: 'active', stripeCurrentPeriodStart: NOV_10, qbrCount, exportCount: 4, ...overrides })
  stripeSub(price, NOV_10, DEC_10)
}

async function deliver(type: string, object: any = mocks.sub) {
  const body = JSON.stringify({ id: `evt_${++mocks.seq}`, type, data: { object } })
  const res = await webhook({ text: async () => body, headers: { get: () => 'sig' } } as any)
  expect(res.status).toBe(200)
}
const invoicePaid = (reason: string) =>
  deliver('invoice.paid', { id: `in_${mocks.seq}`, customer: 'cus_1', subscription: 'sub_1', billing_reason: reason, status: 'paid' })

// Stripe's real order at a renewal: the subscription moves to the new period
// first, and the invoice is finalized and paid about an hour later.
async function renew(price: string, start: Date, end: Date) {
  stripeSub(price, start, end)
  await deliver('customer.subscription.updated')
  await invoicePaid('subscription_cycle')
}

// Because generation is stopped right after the reservation, the route gives
// the reserved unit back (its normal handling of a failed generation). It is
// added again here, as if the generation had succeeded.
async function tryGenerate(): Promise<'allowed' | 'limited'> {
  const res = await generate({ json: async () => ({ clientId: 'client_1', quarter: '4', year: 2026 }) } as any)
  if (res.status === 403) return 'limited'
  mocks.row = { ...mocks.row, qbrCount: mocks.row.qbrCount + 1 }
  return 'allowed'
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  for (const c of ['USD', 'GMD', 'XOF']) for (const p of ['SOLO', 'GROWTH', 'AGENCY']) vi.stubEnv(`STRIPE_PRICE_${p}_${c}`, undefined)
  for (const [k, v] of Object.entries(PRICES)) vi.stubEnv(k, v)
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  mocks.events.clear(); mocks.other.length = 0; mocks.seq = 0
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe.each([['USD', 'usd'], ['GMD', 'gmd'], ['XOF', 'xof']])('%s: paid usage follows the Stripe billing period', (_currency, c) => {
  it('a new calendar month inside the paid period does not reset a Solo customer at the limit', async () => {
    subscribed('SOLO', `${c}_solo`, 20)
    at('2026-12-01')
    expect(await tryGenerate()).toBe('limited')
    expect(mocks.row).toMatchObject({ qbrCount: 20, exportCount: 4, periodStart: NOV_10 })
  })

  it('renewal resets exactly once, in Stripe\'s real event order, and the customer can generate again', async () => {
    subscribed('SOLO', `${c}_solo`, 20)
    at('2026-12-10')
    stripeSub(`${c}_solo`, DEC_10, JAN_10)
    await deliver('customer.subscription.updated')
    expect(mocks.row).toMatchObject({ qbrCount: 20, stripeCurrentPeriodStart: DEC_10 })  // the new period alone does not reset
    await invoicePaid('subscription_cycle')
    expect(mocks.row).toMatchObject({ plan: 'SOLO', qbrCount: 0, exportCount: 0, periodStart: DEC_10 })
    mocks.row.qbrCount = 6

    await invoicePaid('subscription_cycle')          // a second event for the same period
    await deliver('customer.subscription.updated')
    at('2027-01-02')                                 // a new calendar month in the same period
    mocks.row.qbrCount = 19
    expect(await tryGenerate()).toBe('allowed')
    expect(await tryGenerate()).toBe('limited')
    expect(mocks.row).toMatchObject({ qbrCount: 20, periodStart: DEC_10 })
  })

  it.each([
    ['subscription.updated first', ['updated', 'paid']],
    ['invoice.paid first',         ['paid', 'updated']],
  ])('same-period Portal upgrade keeps usage (%s)', async (_label, order) => {
    subscribed('SOLO', `${c}_solo`, 12)
    at('2026-12-03')
    stripeSub(`${c}_growth`, NOV_10, DEC_10)
    for (const e of order) await (e === 'paid' ? invoicePaid('subscription_update') : deliver('customer.subscription.updated'))
    expect(mocks.row).toMatchObject({ plan: 'GROWTH', qbrCount: 12, exportCount: 4, periodStart: NOV_10 })
  })

  it('cancel at period end keeps paid usage until it ends, then Free limits apply with a fresh calendar month', async () => {
    subscribed('SOLO', `${c}_solo`, 15)
    at('2026-12-02')
    stripeSub(`${c}_solo`, NOV_10, DEC_10, 'active', { cancel_at_period_end: true })
    await deliver('customer.subscription.updated')
    expect(await tryGenerate()).toBe('allowed')
    expect(mocks.row).toMatchObject({ plan: 'SOLO', qbrCount: 16, cancelAtPeriodEnd: true })

    at('2026-12-10')
    mocks.sub = { ...mocks.sub, status: 'canceled' }
    await deliver('customer.subscription.deleted')
    expect(mocks.row).toMatchObject({ plan: 'FREE', qbrCount: 16 })
    expect([await tryGenerate(), await tryGenerate(), await tryGenerate(), await tryGenerate()])
      .toEqual(['allowed', 'allowed', 'allowed', 'limited'])
    expect(mocks.row.qbrCount).toBe(3)
  })

  it('downgrade at renewal (Growth → Solo) starts Solo with fresh usage', async () => {
    subscribed('GROWTH', `${c}_growth`, 60)
    at('2026-12-10')
    await renew(`${c}_solo`, DEC_10, JAN_10)
    expect(mocks.row).toMatchObject({ plan: 'SOLO', qbrCount: 0, periodStart: DEC_10 })
    expect(await tryGenerate()).toBe('allowed')
  })
})

describe('unlimited, lapsed and Free plans', () => {
  it.each(['GROWTH', 'AGENCY'])('%s is never limited and a new calendar month does not reset it', async (plan) => {
    subscribed(plan, `usd_${plan.toLowerCase()}`, 500)
    at('2026-12-01')
    expect(await tryGenerate()).toBe('allowed')
    expect(mocks.row).toMatchObject({ qbrCount: 501, periodStart: NOV_10 })
  })

  it('a lapsed Growth (grace over) gets the Free allowance only; paying later does not reset usage twice', async () => {
    subscribed('GROWTH', 'usd_growth', 40, { stripeStatus: 'past_due', status: 'past_due', stripeCurrentPeriodStart: DEC_10, pastDueAt: DEC_10, graceEndsAt: new Date('2026-12-17T12:00:00Z') })
    at('2026-12-20')
    expect([await tryGenerate(), await tryGenerate(), await tryGenerate(), await tryGenerate()])
      .toEqual(['allowed', 'allowed', 'allowed', 'limited'])

    stripeSub('usd_growth', DEC_10, JAN_10)
    await invoicePaid('subscription_cycle')
    expect(mocks.row).toMatchObject({ plan: 'GROWTH', stripeStatus: 'active', qbrCount: 3 })
    expect(await tryGenerate()).toBe('allowed')
  })

  it('Free resets on a new calendar month, and only once in it', async () => {
    setRow({ qbrCount: 3, exportCount: 3 })
    at('2026-11-30')
    expect(await tryGenerate()).toBe('limited')
    at('2026-12-01')
    expect([await tryGenerate(), await tryGenerate(), await tryGenerate(), await tryGenerate()])
      .toEqual(['allowed', 'allowed', 'allowed', 'limited'])
    expect(mocks.row).toMatchObject({ qbrCount: 3, exportCount: 0 })
  })

  it('/api/subscription reads 0 for Free in a new month (the generate page blocks on it) but keeps paid counts', async () => {
    setRow({ qbrCount: 3, exportCount: 2 })
    const read = async () => (await (await getSubscription()).json()).subscription
    at('2026-11-30')
    expect(await read()).toMatchObject({ plan: 'FREE', qbrCount: 3, exportCount: 2 })
    at('2026-12-01')
    expect(await read()).toMatchObject({ plan: 'FREE', qbrCount: 0, exportCount: 0 })
    expect(mocks.row.qbrCount).toBe(3)   // reading never writes
    subscribed('SOLO', 'usd_solo', 18)
    expect(await read()).toMatchObject({ plan: 'SOLO', qbrCount: 18 })
  })

  it('exports follow the same rule: Free resets monthly, Solo does not', async () => {
    const runExport = async () => performQbrExport((await getWorkspaceMembership('clerk_owner')) as any, 'qbr_new', 'pdf')
    setRow({ exportCount: 3, qbrCount: 2 })
    at('2026-11-30')
    await expect(runExport()).rejects.toBeInstanceOf(ExportLimitError)
    at('2026-12-01')
    await expect(runExport()).rejects.toThrow('stop after the quota step')
    expect(mocks.row).toMatchObject({ exportCount: 0, qbrCount: 0 })

    subscribed('SOLO', 'usd_solo', 18)
    await expect(runExport()).rejects.toThrow('stop after the quota step')
    expect(mocks.row).toMatchObject({ qbrCount: 18, exportCount: 4, periodStart: NOV_10 })
  })

  it('no reset ever touches QBR records or export history', async () => {
    subscribed('SOLO', 'usd_solo', 20)
    at('2026-12-10')
    await renew('usd_solo', DEC_10, JAN_10)
    setRow({ qbrCount: 3 })
    await tryGenerate()
    expect(mocks.other).toEqual([])
  })
})
