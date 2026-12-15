import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// EXECUTABLE regression tests for the duplicate-subscription defect found on
// the billing Preview (2026-12-14): a Checkout Session opened before the
// workspace subscribed stayed payable, was paid later, and the webhook moved
// the workspace from its original subscription to the new one.
//
// Clerk, Prisma, the Stripe client and Resend are mocked — no database, no
// Stripe call, no email. Stripe Checkout Sessions, subscriptions and the
// Subscription rows live in memory, the StripeEvent table is stateful, and the
// Workspace row lock really serializes transactions per workspace, so the
// concurrency tests exercise the route's actual locking.

const mocks = vi.hoisted(() => ({
  auth:                     vi.fn(),
  getWorkspaceMembership:   vi.fn(),
  constructEvent:           vi.fn(),
  pricesRetrieve:           vi.fn(),
  createOrRetrieveCustomer: vi.fn(),
  subscriptionsCancel:      vi.fn(),
  refundsCreate:            vi.fn(),
  resendSend:               vi.fn(),
  lockedWorkspaces:         [] as string[],
}))

// ── In-memory Stripe ─────────────────────────────────────────────────────────

type Session = {
  id: string; object: 'checkout.session'; mode: 'subscription'; status: 'open' | 'complete' | 'expired'
  customer: string; url: string | null; success_url: string; expires_at: number
  metadata: Record<string, string>; line_items: { data: { price: { id: string } }[] }; subscription: string | null
}
const S = vi.hoisted(() => ({
  sessions:      new Map<string, any>(),
  subscriptions: new Map<string, any>(),
  invoices:      new Map<string, any>(),
  customers:     new Map<string, any>(),
  seq:           { n: 0 },
}))

const tick = () => new Promise(r => setTimeout(r, 0))

vi.mock('@/lib/stripe', () => ({
  stripe: {
    webhooks: { constructEvent: mocks.constructEvent },
    prices:   { retrieve: mocks.pricesRetrieve },
    checkout: {
      sessions: {
        create: vi.fn(async (args: any) => {
          await tick()
          const id = `cs_test_${++S.seq.n}`
          const session = {
            id, object: 'checkout.session', mode: args.mode, status: 'open', customer: args.customer,
            url: `https://checkout.stripe.com/c/pay/${id}`, success_url: args.success_url, expires_at: args.expires_at,
            metadata: { ...args.metadata }, line_items: { data: [{ price: { id: args.line_items[0].price } }] }, subscription: null,
          }
          S.sessions.set(id, session)
          return { ...session }
        }),
        list: vi.fn(async ({ customer, status }: any) => {
          await tick()
          const data = Array.from(S.sessions.values()).filter(s => s.customer === customer && (!status || s.status === status))
          return { data: data.map(s => ({ ...s })), has_more: false }
        }),
        expire: vi.fn(async (id: string) => {
          await tick()
          const s = S.sessions.get(id)
          if (!s || s.status !== 'open') throw Object.assign(new Error(`Session ${id} is not open`), { statusCode: 400 })
          s.status = 'expired'
          return { ...s }
        }),
        retrieve: vi.fn(async (id: string) => ({ ...S.sessions.get(id) })),
      },
    },
    subscriptions: {
      retrieve: vi.fn(async (id: string) => {
        const sub = S.subscriptions.get(id)
        if (!sub) throw Object.assign(new Error(`No such subscription: '${id}'`), { code: 'resource_missing', statusCode: 404 })
        return { ...sub, metadata: { ...sub.metadata } }
      }),
      list: vi.fn(async ({ customer, status }: any) => {
        const data = Array.from(S.subscriptions.values())
          .filter(s => s.customer === customer && (status === 'all' || s.status !== 'canceled'))
        return { data: data.map(s => ({ ...s })), has_more: false }
      }),
      update: vi.fn(async (id: string, { metadata }: any) => {
        const sub = S.subscriptions.get(id)
        sub.metadata = { ...sub.metadata, ...metadata }
        return { ...sub }
      }),
      cancel: mocks.subscriptionsCancel,
    },
    invoices:  { retrieve: vi.fn(async (id: string) => ({ ...S.invoices.get(id) })) },
    customers: { retrieve: vi.fn(async (id: string) => ({ id, ...S.customers.get(id) })) },
    refunds:   { create: mocks.refundsCreate },
  },
  createOrRetrieveCustomer: mocks.createOrRetrieveCustomer,
}))

// ── In-memory Prisma ─────────────────────────────────────────────────────────

const DB = vi.hoisted(() => ({
  rows:   new Map<string, any>(),
  events: new Map<string, { status: string }>(),
  locks:  new Map<string, Promise<void>>(),
}))

vi.mock('@/lib/prisma', () => {
  const findRow = ({ where }: any) => {
    if (where.workspaceId) return DB.rows.has(where.workspaceId) ? { ...DB.rows.get(where.workspaceId) } : null
    const row = Array.from(DB.rows.values()).find(r => r.stripeCustomerId === where.stripeCustomerId)
    return row ? { ...row } : null
  }
  const subscription = {
    findUnique: vi.fn(async (args: any) => findRow(args)),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const row = DB.rows.get(where.workspaceId)
      if (!row || (row.stripeSubscriptionId ?? null) !== (where.stripeSubscriptionId ?? null)) return { count: 0 }
      DB.rows.set(where.workspaceId, { ...row, ...data })
      return { count: 1 }
    }),
    create: vi.fn(async ({ data }: any) => {
      if (DB.rows.has(data.workspaceId)) throw new Error('Unique constraint failed on the fields: (`workspaceId`)')
      DB.rows.set(data.workspaceId, { ...data })
      return data
    }),
    createMany: vi.fn(async ({ data }: any) => {
      let count = 0
      for (const d of data) if (!DB.rows.has(d.workspaceId)) { DB.rows.set(d.workspaceId, { qbrCount: 0, exportCount: 0, status: 'active', stripeStatus: null, stripeSubscriptionId: null, ...d }); count++ }
      return { count }
    }),
    update: vi.fn(), upsert: vi.fn(),
  }
  const prisma: any = {
    user:        { findUnique: vi.fn(async () => ({ id: 'u_owner', email: 'owner@example.com', name: 'Owner' })) },
    workspace:   { findUnique: vi.fn(async () => null) },
    stripeEvent: {
      findUnique: vi.fn(async ({ where }: any) => DB.events.get(where.stripeEventId) ?? null),
      upsert:     vi.fn(async ({ where }: any) => { DB.events.set(where.stripeEventId, { status: 'PROCESSING' }) }),
      update:     vi.fn(async ({ where, data }: any) => { DB.events.set(where.stripeEventId, { status: data.status }) }),
    },
    subscription,
  }
  // The Workspace row lock (SELECT … FOR UPDATE) held until the transaction
  // ends: a second transaction for the same workspace waits for the first.
  prisma.$transaction = async (fn: (tx: any) => unknown) => {
    const releases: (() => void)[] = []
    const tx = {
      ...prisma,
      $queryRaw: async (_sql: TemplateStringsArray, workspaceId: string) => {
        const previous = DB.locks.get(workspaceId) ?? Promise.resolve()
        let release!: () => void
        const mine = new Promise<void>(r => (release = r))
        DB.locks.set(workspaceId, previous.then(() => mine))
        await previous
        mocks.lockedWorkspaces.push(workspaceId)
        releases.push(release)
        return []
      },
    }
    try { return await fn(tx) } finally { releases.forEach(r => r()) }
  }
  return { prisma }
})

vi.mock('@clerk/nextjs/server', () => ({ auth: mocks.auth }))
vi.mock('@/lib/workspace', () => ({ getWorkspaceMembership: mocks.getWorkspaceMembership }))
vi.mock('resend', () => ({ Resend: class { emails = { send: mocks.resendSend } } }))

import { POST as checkout } from '@/app/api/billing/checkout/route'
import { POST as webhook } from '@/app/api/webhooks/stripe/route'
import { CHECKOUT_SESSION_TTL_SECONDS } from '@/lib/billing/checkout-sessions'
import { ALERTED_METADATA_KEY, DUPLICATE_METADATA_KEY } from '@/lib/billing/duplicate-subscription'

// ── Fixtures ─────────────────────────────────────────────────────────────────

const ORIGIN = 'https://qbrdeck.misecuretechsolutions.com'
const PRICES: Record<string, string> = {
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
const AMOUNTS: Record<string, [string, number]> = {
  price_gmd_solo: ['gmd', 200_000], price_gmd_growth: ['gmd', 400_000], price_gmd_agency: ['gmd', 750_000],
  price_xof_solo: ['xof', 15_000],  price_xof_growth: ['xof', 30_000],  price_xof_agency: ['xof', 55_000],
}
const ENV_KEYS = [...Object.keys(PRICES), 'STRIPE_PRICE_SOLO_USD', 'STRIPE_PRICE_GROWTH_USD', 'STRIPE_PRICE_AGENCY_USD', 'BILLING_ALERT_EMAIL']
const savedEnv: Record<string, string | undefined> = {}

const USD_SOLO   = { plan: 'SOLO',   region: 'GLOBAL',   currency: 'USD' }
const USD_GROWTH = { plan: 'GROWTH', region: 'GLOBAL',   currency: 'USD' }
const GMD_SOLO   = { plan: 'SOLO',   region: 'GM',       currency: 'GMD' }
const XOF_SOLO   = { plan: 'SOLO',   region: 'XOF_ZONE', currency: 'XOF' }

const customerOf = (ws: string) => `cus_${ws}`

function freeRow(ws: string, overrides: Record<string, any> = {}) {
  return {
    workspaceId: ws, stripeCustomerId: customerOf(ws), stripeSubscriptionId: null, stripePriceId: null,
    plan: 'FREE', status: 'active', stripeStatus: null, qbrCount: 2, exportCount: 1,
    periodStart: new Date(0), stripeCurrentPeriodStart: null, pastDueAt: null, graceEndsAt: null, cancelAtPeriodEnd: false,
    ...overrides,
  }
}

function paidRow(ws: string, subId: string, priceId: string, plan: string, overrides: Record<string, any> = {}) {
  return freeRow(ws, {
    stripeSubscriptionId: subId, stripePriceId: priceId, plan, status: 'active', stripeStatus: 'active',
    qbrCount: 7, exportCount: 3, stripeCurrentPeriodStart: new Date(1_700_000_000_000), ...overrides,
  })
}

function stripeSub(id: string, ws: string, priceId: string, status = 'active', overrides: Record<string, any> = {}) {
  const sub = {
    id, object: 'subscription', customer: customerOf(ws), status, created: 1_700_000_000,
    cancel_at_period_end: false, current_period_start: 1_700_000_000, current_period_end: 1_702_592_000,
    items: { data: [{ price: { id: priceId } }] }, latest_invoice: `in_${id}`, metadata: {}, ...overrides,
  }
  S.subscriptions.set(id, sub)
  const [currency, amount] = AMOUNTS[priceId] ?? ['usd', priceId.endsWith('solo') ? 4900 : priceId.endsWith('growth') ? 9900 : 19900]
  S.invoices.set(`in_${id}`, {
    id: `in_${id}`, status: 'paid', amount_paid: amount, currency, payment_intent: `pi_${id}`, charge: `ch_${id}`,
    customer: customerOf(ws), subscription: id,
  })
  return sub
}

function openSession(ws: string, priceId: string, overrides: Partial<Session> = {}) {
  const id = `cs_test_${++S.seq.n}`
  const s: Session = {
    id, object: 'checkout.session', mode: 'subscription', status: 'open', customer: customerOf(ws),
    url: `https://checkout.stripe.com/c/pay/${id}`, success_url: `${ORIGIN}/dashboard/billing?success=true`,
    expires_at: Math.floor(Date.now() / 1000) + 25 * 60, metadata: { workspaceId: ws },
    line_items: { data: [{ price: { id: priceId } }] }, subscription: null, ...overrides,
  }
  S.sessions.set(id, s)
  return s
}

function as(ws: string) {
  mocks.getWorkspaceMembership.mockResolvedValue({ workspaceId: ws, role: 'OWNER' })
}

async function requestCheckout(body: unknown) {
  const url = `${ORIGIN}/api/billing/checkout`
  const res = await checkout({
    json: async () => body, url, nextUrl: new URL(url),
    headers: new Headers({ origin: ORIGIN, host: new URL(ORIGIN).host }),
  } as any)
  return { status: res.status, data: await res.json() }
}

// Each delivery carries its own event in the request body, so concurrent
// deliveries cannot see each other's event.
async function deliver(id: string, type: string, object: any) {
  const body = JSON.stringify({ id, type, data: { object } })
  const res = await webhook({ text: async () => body, headers: { get: () => 'sig' } } as any)
  return { status: res.status, data: await res.json() }
}

function sessionsOf(ws: string, status?: Session['status']) {
  return Array.from(S.sessions.values()).filter(s => s.metadata.workspaceId === ws && (!status || s.status === status))
}

const duplicateAlerts = () =>
  (console.error as any).mock.calls.map((c: any[]) => String(c[0])).filter((m: string) => m.includes('DUPLICATE_SUBSCRIPTION'))

function regionalPreview() {
  vi.stubEnv('VERCEL_ENV', 'preview')
  vi.stubEnv('BILLING_PREVIEW_REGIONS', 'GM,XOF_ZONE')
  mocks.pricesRetrieve.mockImplementation(async (id: string) => ({
    id, active: true, currency: AMOUNTS[id][0], unit_amount: AMOUNTS[id][1], type: 'recurring',
    recurring: { interval: 'month', interval_count: 1 },
  }))
}

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k] }
  Object.assign(process.env, PRICES)
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('NODE_ENV', 'production')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})

  S.sessions.clear(); S.subscriptions.clear(); S.invoices.clear(); S.customers.clear(); S.seq.n = 0
  DB.rows.clear(); DB.events.clear(); DB.locks.clear()
  mocks.lockedWorkspaces.length = 0

  mocks.auth.mockReturnValue({ userId: 'clerk_owner' })
  mocks.constructEvent.mockImplementation((body: string) => JSON.parse(body))
  as('ws_a')
  // One Stripe customer per workspace (lib/stripe.ts), tagged with it.
  mocks.createOrRetrieveCustomer.mockImplementation(async ({ workspaceId }: any) => {
    S.customers.set(customerOf(workspaceId), { metadata: { workspaceId } })
    const row = DB.rows.get(workspaceId)
    if (row) DB.rows.set(workspaceId, { ...row, stripeCustomerId: customerOf(workspaceId) })
    return customerOf(workspaceId)
  })
  for (const ws of ['ws_a', 'ws_b']) S.customers.set(customerOf(ws), { metadata: { workspaceId: ws } })
  mocks.resendSend.mockResolvedValue({ data: { id: 'email_1' }, error: null })
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// ═════════════════════════════════════════════════════════════════════════════
// Checkout: one payable session per workspace
// ═════════════════════════════════════════════════════════════════════════════

describe('checkout — one payable Checkout Session per workspace', () => {
  it('a new session expires in 30 minutes (plus a clock-skew margin), not Stripe\'s 24-hour default', async () => {
    const before = Math.floor(Date.now() / 1000)
    const { status } = await requestCheckout(USD_SOLO)
    expect(status).toBe(200)
    const [s] = sessionsOf('ws_a')
    expect(CHECKOUT_SESSION_TTL_SECONDS).toBe(30 * 60 + 30)
    expect(s.expires_at - before).toBeGreaterThanOrEqual(30 * 60)
    expect(s.expires_at - before).toBeLessThanOrEqual(31 * 60)
  })

  it('runs under the Workspace row lock, and creates the FREE placeholder row first (ON CONFLICT DO NOTHING)', async () => {
    await requestCheckout(USD_SOLO)
    expect(mocks.lockedWorkspaces).toEqual(['ws_a'])
    const { prisma } = await import('@/lib/prisma')
    expect((prisma.subscription.createMany as any).mock.calls[0][0]).toEqual({
      data: [{ workspaceId: 'ws_a', stripeCustomerId: 'free_ws_a', plan: 'FREE' }],
      skipDuplicates: true,
    })
  })

  it('multiple browser tabs, same plan: the second tab gets the SAME session back; nothing new is payable', async () => {
    const first  = await requestCheckout(USD_SOLO)
    const second = await requestCheckout(USD_SOLO)
    expect(second.status).toBe(200)
    expect(second.data.url).toBe(first.data.url)
    expect(sessionsOf('ws_a')).toHaveLength(1)
    expect(sessionsOf('ws_a', 'open')).toHaveLength(1)
  })

  it('multiple browser tabs, different plans: the earlier session is expired, only the newest stays payable', async () => {
    const solo   = await requestCheckout(USD_SOLO)
    const growth = await requestCheckout(USD_GROWTH)
    expect(growth.data.url).not.toBe(solo.data.url)
    const open = sessionsOf('ws_a', 'open')
    expect(open).toHaveLength(1)
    expect(open[0].line_items.data[0].price.id).toBe('price_usd_growth')
    expect(sessionsOf('ws_a', 'expired')).toHaveLength(1)
  })

  it('simultaneous Checkout requests (double click, two tabs) produce exactly ONE payable session', async () => {
    const results = await Promise.all([requestCheckout(USD_SOLO), requestCheckout(USD_SOLO), requestCheckout(USD_SOLO)])
    expect(results.map(r => r.status)).toEqual([200, 200, 200])
    expect(new Set(results.map(r => r.data.url)).size).toBe(1)
    expect(sessionsOf('ws_a')).toHaveLength(1)
    expect(mocks.lockedWorkspaces).toEqual(['ws_a', 'ws_a', 'ws_a'])
  })

  it('simultaneous requests for DIFFERENT plans still leave only one payable session', async () => {
    await Promise.all([requestCheckout(USD_SOLO), requestCheckout(USD_GROWTH)])
    expect(sessionsOf('ws_a', 'open')).toHaveLength(1)
  })

  it('an old session from before this fix (24h expiry) is superseded: expired, never handed out again if nearly expired', async () => {
    const stale = openSession('ws_a', 'price_usd_solo', { expires_at: Math.floor(Date.now() / 1000) + 5 * 60 })
    const { data } = await requestCheckout(USD_SOLO)
    expect(data.url).not.toBe(stale.url)
    expect(S.sessions.get(stale.id).status).toBe('expired')
    expect(sessionsOf('ws_a', 'open')).toHaveLength(1)
  })

  it('a session started from another origin is not reused (it would return to the wrong deployment): replaced', async () => {
    const other = openSession('ws_a', 'price_usd_solo', { success_url: 'https://qbrdeck-other.vercel.app/dashboard/billing?success=true' })
    const { data } = await requestCheckout(USD_SOLO)
    expect(data.url).not.toBe(other.url)
    expect(S.sessions.get(other.id).status).toBe('expired')
  })

  it('stale session paid while being superseded → 409 SUBSCRIPTION_EXISTS, no new session', async () => {
    const stale = openSession('ws_a', 'price_usd_growth')
    const { stripe } = await import('@/lib/stripe')
    ;(stripe.checkout.sessions.expire as any).mockImplementationOnce(async (id: string) => {
      S.sessions.get(id).status = 'complete'       // the customer just paid it
      throw Object.assign(new Error('This Checkout Session is already complete'), { statusCode: 400 })
    })
    const { status, data } = await requestCheckout(USD_SOLO)
    expect(status).toBe(409)
    expect(data.code).toBe('SUBSCRIPTION_EXISTS')
    expect(S.sessions.get(stale.id).status).toBe('complete')
    expect(sessionsOf('ws_a')).toHaveLength(1)
  })

  it.each(['subscriptions.list', 'sessions.list', 'sessions.expire'])(
    'Stripe %s failing fails closed: 500, and no new session is created',
    async (call) => {
      const superseded = openSession('ws_a', 'price_usd_growth')
      const { stripe } = await import('@/lib/stripe')
      const target: any = {
        'subscriptions.list': stripe.subscriptions.list,
        'sessions.list':      stripe.checkout.sessions.list,
        'sessions.expire':    stripe.checkout.sessions.expire,
      }[call]
      target.mockRejectedValueOnce(new Error('Stripe down'))
      expect((await requestCheckout(USD_SOLO)).status).toBe(500)
      expect(sessionsOf('ws_a').map(s => s.id)).toEqual([superseded.id])
    },
  )

  it.each(['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'])(
    'a %s Stripe subscription not yet recorded locally (webhook pending) → 409, no session',
    async (status) => {
      stripeSub('sub_pending', 'ws_a', 'price_usd_solo', status)
      const res = await requestCheckout(USD_GROWTH)
      expect(res.status).toBe(409)
      expect(sessionsOf('ws_a')).toHaveLength(0)
    },
  )

  it.each(['canceled', 'incomplete_expired'])('an ended (%s) Stripe subscription does not block a new checkout', async (status) => {
    stripeSub('sub_ended', 'ws_a', 'price_usd_solo', status)
    expect((await requestCheckout(USD_SOLO)).status).toBe(200)
  })

  it('the lock re-checks the stored subscription: a webhook that landed meanwhile → 409', async () => {
    DB.rows.set('ws_a', freeRow('ws_a'))
    const { prisma } = await import('@/lib/prisma')
    // Outer guard reads FREE; by the time the lock is held the webhook has written SOLO.
    ;(prisma.subscription.findUnique as any)
      .mockImplementationOnce(async () => freeRow('ws_a'))
      .mockImplementationOnce(async () => paidRow('ws_a', 'sub_1', 'price_usd_solo', 'SOLO'))
    const { status } = await requestCheckout(USD_GROWTH)
    expect(status).toBe(409)
    expect(sessionsOf('ws_a')).toHaveLength(0)
  })

  it('another workspace\'s open session is never reused or expired, even on the same Stripe customer', async () => {
    const foreign = openSession('ws_b', 'price_usd_solo', { customer: customerOf('ws_a') })
    await requestCheckout(USD_SOLO)
    expect(S.sessions.get(foreign.id).status).toBe('open')
    expect(sessionsOf('ws_a', 'open')).toHaveLength(1)
  })

  it('separate workspaces of the same owner each keep their own payable session', async () => {
    as('ws_a'); const a = await requestCheckout(USD_SOLO)
    as('ws_b'); const b = await requestCheckout(USD_SOLO)
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(a.data.url).not.toBe(b.data.url)
    expect(sessionsOf('ws_a', 'open')).toHaveLength(1)
    expect(sessionsOf('ws_b', 'open')).toHaveLength(1)
    expect(sessionsOf('ws_a', 'open')[0].customer).toBe(customerOf('ws_a'))
    expect(sessionsOf('ws_b', 'open')[0].customer).toBe(customerOf('ws_b'))
  })

  it('a paid workspace does not block checkout for the owner\'s other, Free workspace', async () => {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_a', 'price_usd_growth', 'GROWTH'))
    stripeSub('sub_a', 'ws_a', 'price_usd_growth')
    as('ws_b')
    expect((await requestCheckout(USD_SOLO)).status).toBe(200)
    expect(sessionsOf('ws_b', 'open')).toHaveLength(1)
  })

  it('GMD → XOF switch in Preview: the GMD session is expired, the XOF one is the only payable session', async () => {
    regionalPreview()
    const gmd = await requestCheckout(GMD_SOLO)
    const xof = await requestCheckout(XOF_SOLO)
    expect(gmd.status).toBe(200)
    expect(xof.status).toBe(200)
    const open = sessionsOf('ws_a', 'open')
    expect(open).toHaveLength(1)
    expect(open[0].line_items.data[0].price.id).toBe('price_xof_solo')
    expect(open[0].metadata).toMatchObject({ currency: 'XOF', region: 'XOF_ZONE' })
  })

  it('same GMD plan twice in Preview → the GMD session is reused', async () => {
    regionalPreview()
    const first  = await requestCheckout(GMD_SOLO)
    const second = await requestCheckout(GMD_SOLO)
    expect(second.data.url).toBe(first.data.url)
    expect(sessionsOf('ws_a')).toHaveLength(1)
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// Webhook: the original live subscription keeps authority
// ═════════════════════════════════════════════════════════════════════════════

describe('webhook — a second live subscription never replaces the original', () => {
  function subscribedSolo() {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_solo', 'price_usd_solo', 'SOLO'))
    stripeSub('sub_solo', 'ws_a', 'price_usd_solo', 'active', { created: 1_700_000_000 })
  }

  it('the production defect: a stale Growth Checkout paid after Solo → stays Solo, usage kept, duplicate reported', async () => {
    subscribedSolo()
    stripeSub('sub_growth', 'ws_a', 'price_usd_growth', 'active', { created: 1_700_001_000 })
    const before = { ...DB.rows.get('ws_a') }

    for (const [id, type, object] of [
      ['evt_created',  'customer.subscription.created', S.subscriptions.get('sub_growth')],
      ['evt_paid',     'invoice.paid',                  { id: 'in_sub_growth', customer: customerOf('ws_a'), subscription: 'sub_growth' }],
      ['evt_updated',  'customer.subscription.updated', S.subscriptions.get('sub_growth')],
      ['evt_checkout', 'checkout.session.completed',    { id: 'cs_stale', customer: customerOf('ws_a'), subscription: 'sub_growth', metadata: { workspaceId: 'ws_a' } }],
    ] as const) {
      const res = await deliver(id, type, object)
      expect(res.status).toBe(200)
      expect(DB.events.get(id)?.status).toBe('PROCESSED')
    }

    expect(DB.rows.get('ws_a')).toEqual(before)           // plan, subscription, usage: all unchanged
    expect(DB.rows.get('ws_a')).toMatchObject({ plan: 'SOLO', stripeSubscriptionId: 'sub_solo', qbrCount: 7, exportCount: 3 })

    // Reported exactly once (the flag stops repeats), with everything needed to recover.
    const alerts = duplicateAlerts()
    expect(alerts).toHaveLength(1)
    const report = JSON.parse(alerts[0].slice(alerts[0].indexOf('{')))
    expect(report).toMatchObject({
      workspaceId: 'ws_a', authoritativeId: 'sub_solo', duplicateId: 'sub_growth', customerId: customerOf('ws_a'),
      priceId: 'price_usd_growth', latestInvoiceId: 'in_sub_growth', invoiceStatus: 'paid', amountPaid: 9900,
      currency: 'usd', paymentIntentId: 'pi_sub_growth', chargeId: 'ch_sub_growth',
    })
    expect(S.subscriptions.get('sub_growth').metadata[DUPLICATE_METADATA_KEY]).toBe('sub_solo')

    // Detection only: nothing is canceled or refunded automatically.
    expect(mocks.subscriptionsCancel).not.toHaveBeenCalled()
    expect(mocks.refundsCreate).not.toHaveBeenCalled()
  })

  it('stale checkout completion also expires the workspace\'s other open sessions (and only its own)', async () => {
    subscribedSolo()
    stripeSub('sub_growth', 'ws_a', 'price_usd_growth', 'active', { created: 1_700_001_000 })
    const leftover = openSession('ws_a', 'price_usd_agency')
    const foreign  = openSession('ws_b', 'price_usd_agency')
    await deliver('evt_co', 'checkout.session.completed', { id: 'cs_paid', customer: customerOf('ws_a'), subscription: 'sub_growth', metadata: { workspaceId: 'ws_a' } })
    expect(S.sessions.get(leftover.id).status).toBe('expired')
    expect(S.sessions.get(foreign.id).status).toBe('open')
  })

  it('an OLDER second live subscription is a duplicate too; the stored one stays', async () => {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_new', 'price_usd_growth', 'GROWTH'))
    stripeSub('sub_new', 'ws_a', 'price_usd_growth', 'active', { created: 1_700_002_000 })
    stripeSub('sub_old', 'ws_a', 'price_usd_solo',   'active', { created: 1_700_000_000 })
    await deliver('evt_old', 'customer.subscription.updated', S.subscriptions.get('sub_old'))
    expect(DB.rows.get('ws_a')).toMatchObject({ stripeSubscriptionId: 'sub_new', plan: 'GROWTH' })
    expect(duplicateAlerts()).toHaveLength(1)
  })

  it.each(['past_due', 'unpaid', 'paused', 'trialing'])('a %s stored subscription keeps authority too', async (status) => {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_solo', 'price_usd_solo', 'SOLO', { status, stripeStatus: status }))
    stripeSub('sub_solo', 'ws_a', 'price_usd_solo', status)
    stripeSub('sub_dup', 'ws_a', 'price_usd_agency', 'active', { created: 1_800_000_000 })
    await deliver('evt_dup', 'customer.subscription.created', S.subscriptions.get('sub_dup'))
    expect(DB.rows.get('ws_a')).toMatchObject({ stripeSubscriptionId: 'sub_solo', plan: 'SOLO' })
    expect(duplicateAlerts()).toHaveLength(1)
  })

  it('concurrent subscription-created events for two new subscriptions: the first is adopted, the second is a duplicate', async () => {
    DB.rows.set('ws_a', freeRow('ws_a'))
    stripeSub('sub_first',  'ws_a', 'price_usd_solo',   'active', { created: 1_700_000_000 })
    stripeSub('sub_second', 'ws_a', 'price_usd_growth', 'active', { created: 1_700_000_001 })

    // Both read "no stored subscription" before either writes.
    const { prisma } = await import('@/lib/prisma')
    const staleFree = async () => freeRow('ws_a')
    ;(prisma.subscription.findUnique as any).mockImplementationOnce(staleFree).mockImplementationOnce(staleFree)
      .mockImplementationOnce(staleFree).mockImplementationOnce(staleFree)
    const [first, second] = await Promise.all([
      deliver('evt_c1', 'customer.subscription.created', S.subscriptions.get('sub_first')),
      deliver('evt_c2', 'customer.subscription.created', S.subscriptions.get('sub_second')),
    ])
    // Exactly one conditional write wins; the loser is FAILED for Stripe to retry.
    expect([first.status, second.status].sort()).toEqual([200, 500])
    const winner = DB.rows.get('ws_a').stripeSubscriptionId
    const loser  = winner === 'sub_first' ? 'sub_second' : 'sub_first'
    const loserEvent = loser === 'sub_first' ? 'evt_c1' : 'evt_c2'
    expect(DB.events.get(loserEvent)?.status).toBe('FAILED')

    // Stripe's retry sees the winner stored: the loser is a reported duplicate, not adopted.
    const retry = await deliver(loserEvent, 'customer.subscription.created', S.subscriptions.get(loser))
    expect(retry.status).toBe(200)
    expect(DB.rows.get('ws_a').stripeSubscriptionId).toBe(winner)
    expect(duplicateAlerts()).toHaveLength(1)
  })

  it('duplicate webhook delivery: the same event id is not processed again; a new event id for a flagged duplicate does not re-alert', async () => {
    subscribedSolo()
    stripeSub('sub_growth', 'ws_a', 'price_usd_growth', 'active', { created: 1_700_001_000 })
    await deliver('evt_dup', 'customer.subscription.created', S.subscriptions.get('sub_growth'))
    const again = await deliver('evt_dup', 'customer.subscription.created', S.subscriptions.get('sub_growth'))
    expect(again.data).toEqual({ received: true, idempotent: true })
    await deliver('evt_dup_renewal', 'customer.subscription.updated', S.subscriptions.get('sub_growth'))
    expect(duplicateAlerts()).toHaveLength(1)
    expect(DB.rows.get('ws_a')).toMatchObject({ stripeSubscriptionId: 'sub_solo', plan: 'SOLO', qbrCount: 7 })
  })

  it('operator is emailed once when BILLING_ALERT_EMAIL is set; later events do not email again', async () => {
    process.env.BILLING_ALERT_EMAIL = 'ops@example.com'
    subscribedSolo()
    stripeSub('sub_growth', 'ws_a', 'price_usd_growth', 'active', { created: 1_700_001_000 })
    const res = await deliver('evt_mail', 'customer.subscription.created', S.subscriptions.get('sub_growth'))
    await deliver('evt_later', 'customer.subscription.updated', S.subscriptions.get('sub_growth'))
    expect(res.status).toBe(200)
    expect(mocks.resendSend).toHaveBeenCalledTimes(1)
    const mail = mocks.resendSend.mock.calls[0][0]
    expect(mail.to).toBe('ops@example.com')
    expect(mail.html).toContain('sub_growth')
    expect(mail.html).toContain('in_sub_growth')
    expect(mail.html).toContain('ws_a')
    expect(S.subscriptions.get('sub_growth').metadata[ALERTED_METADATA_KEY]).toBeTruthy()
  })

  it.each([
    ['Resend rejects the email ({ error }, no throw)', () => mocks.resendSend.mockResolvedValueOnce({ data: null, error: { message: 'domain not verified' } })],
    ['the network fails (throw)',                      () => mocks.resendSend.mockRejectedValueOnce(new Error('email down'))],
  ])('alert not delivered — %s: event FAILED, not suppressed, and the Stripe retry sends it', async (_case, failOnce) => {
    process.env.BILLING_ALERT_EMAIL = 'ops@example.com'
    subscribedSolo()
    const before = { ...DB.rows.get('ws_a') }
    stripeSub('sub_growth', 'ws_a', 'price_usd_growth', 'active', { created: 1_700_001_000 })
    const leftover  = openSession('ws_a', 'price_usd_agency')
    const completed = { id: 'cs_paid', customer: customerOf('ws_a'), subscription: 'sub_growth', metadata: { workspaceId: 'ws_a' } }
    failOnce()

    const failed = await deliver('evt_mail', 'checkout.session.completed', completed)
    expect(failed.status).toBe(500)
    expect(DB.events.get('evt_mail')?.status).toBe('FAILED')
    expect(S.sessions.get(leftover.id).status).toBe('expired')   // done before the alert was attempted
    expect(S.subscriptions.get('sub_growth').metadata[DUPLICATE_METADATA_KEY]).toBe('sub_solo')
    expect(S.subscriptions.get('sub_growth').metadata).not.toHaveProperty(ALERTED_METADATA_KEY)

    const retry = await deliver('evt_mail', 'checkout.session.completed', completed)
    expect(retry.status).toBe(200)
    expect(DB.events.get('evt_mail')?.status).toBe('PROCESSED')
    expect(mocks.resendSend).toHaveBeenCalledTimes(2)
    expect(S.subscriptions.get('sub_growth').metadata[ALERTED_METADATA_KEY]).toBeTruthy()
    expect(DB.rows.get('ws_a')).toEqual(before)
  })

  it('a duplicate flagged while no alert address was configured is emailed once one is; the flag is never rewritten', async () => {
    subscribedSolo()
    stripeSub('sub_growth', 'ws_a', 'price_usd_growth', 'active', { created: 1_700_001_000 })
    const { stripe } = await import('@/lib/stripe')
    await deliver('evt_1', 'customer.subscription.created', S.subscriptions.get('sub_growth'))
    await deliver('evt_2', 'customer.subscription.updated', S.subscriptions.get('sub_growth'))
    expect(mocks.resendSend).not.toHaveBeenCalled()
    expect(stripe.subscriptions.update).toHaveBeenCalledTimes(1)  // rewriting it would loop through our own webhook

    process.env.BILLING_ALERT_EMAIL = 'ops@example.com'
    await deliver('evt_3', 'customer.subscription.updated', S.subscriptions.get('sub_growth'))
    expect(mocks.resendSend).toHaveBeenCalledTimes(1)
  })

  it('a Stripe error while flagging/describing the duplicate still logs it and acknowledges the event', async () => {
    subscribedSolo()
    stripeSub('sub_growth', 'ws_a', 'price_usd_growth', 'active', { created: 1_700_001_000 })
    const { stripe } = await import('@/lib/stripe')
    ;(stripe.subscriptions.update as any).mockRejectedValueOnce(new Error('Stripe down'))
    ;(stripe.invoices.retrieve as any).mockRejectedValueOnce(new Error('Stripe down'))
    const res = await deliver('evt_err', 'customer.subscription.created', S.subscriptions.get('sub_growth'))
    expect(res.status).toBe(200)
    expect(duplicateAlerts()).toHaveLength(1)
    expect(DB.rows.get('ws_a')).toMatchObject({ stripeSubscriptionId: 'sub_solo' })
  })
})

describe('webhook — legitimate changes are unaffected', () => {
  it('Portal upgrade on the SAME subscription (Solo → Growth → Agency): applied, usage NOT reset, no alert', async () => {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_1', 'price_usd_solo', 'SOLO'))
    for (const [n, price, plan] of [[1, 'price_usd_growth', 'GROWTH'], [2, 'price_usd_agency', 'AGENCY']] as const) {
      stripeSub('sub_1', 'ws_a', price)
      const res = await deliver(`evt_up_${n}`, 'customer.subscription.updated', S.subscriptions.get('sub_1'))
      expect(res.status).toBe(200)
      expect(DB.rows.get('ws_a')).toMatchObject({ plan, stripeSubscriptionId: 'sub_1', qbrCount: 7, exportCount: 3 })
    }
    expect(duplicateAlerts()).toHaveLength(0)
  })

  it('scheduled downgrade / cancellation at period end on the same subscription is recorded, plan kept until then', async () => {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_1', 'price_usd_growth', 'GROWTH'))
    stripeSub('sub_1', 'ws_a', 'price_usd_growth', 'active', { cancel_at_period_end: true })
    await deliver('evt_cancel_at_end', 'customer.subscription.updated', S.subscriptions.get('sub_1'))
    expect(DB.rows.get('ws_a')).toMatchObject({ plan: 'GROWTH', cancelAtPeriodEnd: true, stripeSubscriptionId: 'sub_1' })
    expect(duplicateAlerts()).toHaveLength(0)
  })

  it.each(['canceled', 'incomplete_expired'])('an ended (%s) stored subscription is replaced by a new paid one (usage restarts)', async (status) => {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_old', 'price_usd_solo', 'SOLO', { status, stripeStatus: status }))
    stripeSub('sub_old', 'ws_a', 'price_usd_solo', status)
    stripeSub('sub_new', 'ws_a', 'price_usd_growth', 'active', { created: 1_800_000_000 })
    await deliver('evt_new', 'checkout.session.completed', { id: 'cs_new', customer: customerOf('ws_a'), subscription: 'sub_new', metadata: { workspaceId: 'ws_a' } })
    expect(DB.rows.get('ws_a')).toMatchObject({ plan: 'GROWTH', stripeSubscriptionId: 'sub_new', qbrCount: 0, exportCount: 0 })
    expect(duplicateAlerts()).toHaveLength(0)
  })

  it('a never-paid (incomplete) stored subscription is replaced by a newer paid one', async () => {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_unpaid', 'price_usd_solo', 'FREE', { status: 'incomplete', stripeStatus: 'incomplete' }))
    stripeSub('sub_unpaid', 'ws_a', 'price_usd_solo', 'incomplete', { created: 1_700_000_000 })
    stripeSub('sub_paid',   'ws_a', 'price_usd_solo', 'active',     { created: 1_700_000_500 })
    await deliver('evt_paid_sub', 'customer.subscription.updated', S.subscriptions.get('sub_paid'))
    expect(DB.rows.get('ws_a')).toMatchObject({ plan: 'SOLO', stripeSubscriptionId: 'sub_paid' })
    expect(duplicateAlerts()).toHaveLength(0)
  })

  it('first activation via checkout expires the workspace\'s other open sessions; another workspace\'s stay open', async () => {
    DB.rows.set('ws_a', freeRow('ws_a'))
    stripeSub('sub_first', 'ws_a', 'price_usd_solo')
    const tabTwo  = openSession('ws_a', 'price_usd_growth')
    const foreign = openSession('ws_b', 'price_usd_growth')
    const res = await deliver('evt_first', 'checkout.session.completed', { id: 'cs_paid', customer: customerOf('ws_a'), subscription: 'sub_first', metadata: { workspaceId: 'ws_a' } })
    expect(res.status).toBe(200)
    expect(DB.rows.get('ws_a')).toMatchObject({ plan: 'SOLO', stripeSubscriptionId: 'sub_first' })
    expect(S.sessions.get(tabTwo.id).status).toBe('expired')
    expect(S.sessions.get(foreign.id).status).toBe('open')
  })

  it('a session-expiry failure after activation never fails the activation', async () => {
    DB.rows.set('ws_a', freeRow('ws_a'))
    stripeSub('sub_first', 'ws_a', 'price_usd_solo')
    const { stripe } = await import('@/lib/stripe')
    ;(stripe.checkout.sessions.list as any).mockRejectedValueOnce(new Error('Stripe down'))
    const res = await deliver('evt_first', 'checkout.session.completed', { id: 'cs_paid', customer: customerOf('ws_a'), subscription: 'sub_first', metadata: { workspaceId: 'ws_a' } })
    expect(res.status).toBe(200)
    expect(DB.rows.get('ws_a')).toMatchObject({ plan: 'SOLO', stripeSubscriptionId: 'sub_first' })
  })

  it('no subscription row yet: first checkout creates it and expires the leftovers', async () => {
    stripeSub('sub_first', 'ws_a', 'price_usd_agency')
    const leftover = openSession('ws_a', 'price_usd_solo')
    await deliver('evt_first', 'checkout.session.completed', { id: 'cs_paid', customer: customerOf('ws_a'), subscription: 'sub_first', metadata: { workspaceId: 'ws_a' } })
    expect(DB.rows.get('ws_a')).toMatchObject({ plan: 'AGENCY', stripeSubscriptionId: 'sub_first' })
    expect(S.sessions.get(leftover.id).status).toBe('expired')
  })
})

describe('USD, GMD and XOF', () => {
  it.each([
    ['GMD', 'price_gmd_solo', 'price_gmd_agency', 'gmd', 750_000],
    ['XOF', 'price_xof_solo', 'price_xof_agency', 'xof', 55_000],
    ['USD', 'price_usd_solo', 'price_usd_agency', 'usd', 19_900],
  ])('%s: a duplicate is detected with its own currency and amount; the original plan is kept', async (_c, original, dupPrice, currency, amount) => {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_orig', original, 'SOLO'))
    stripeSub('sub_orig', 'ws_a', original)
    stripeSub('sub_dup', 'ws_a', dupPrice, 'active', { created: 1_800_000_000 })
    await deliver('evt_dup', 'customer.subscription.created', S.subscriptions.get('sub_dup'))
    expect(DB.rows.get('ws_a')).toMatchObject({ plan: 'SOLO', stripeSubscriptionId: 'sub_orig', stripePriceId: original })
    const report = JSON.parse(duplicateAlerts()[0].split('DUPLICATE_SUBSCRIPTION ')[1])
    expect(report).toMatchObject({ priceId: dupPrice, currency, amountPaid: amount })
  })

  it.each([
    ['GMD', 'price_gmd_solo', 'price_gmd_growth', 'GROWTH'],
    ['XOF', 'price_xof_growth', 'price_xof_agency', 'AGENCY'],
  ])('%s Portal upgrade on the same subscription is recognized', async (_c, from, to, plan) => {
    DB.rows.set('ws_a', paidRow('ws_a', 'sub_1', from, 'SOLO'))
    stripeSub('sub_1', 'ws_a', to)
    await deliver('evt_up', 'customer.subscription.updated', S.subscriptions.get('sub_1'))
    expect(DB.rows.get('ws_a')).toMatchObject({ plan, stripePriceId: to, qbrCount: 7 })
    expect(duplicateAlerts()).toHaveLength(0)
  })
})
