import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { eventStore } from './helpers/stripe-event-store'

// EXECUTABLE tests for event claiming, crash recovery and payment grace in the
// Stripe webhook. Time is controlled; a killed run is a promise that never
// settles. Real PostgreSQL locking is not simulated here.

const t = vi.hoisted(() => ({
  row:    null as any,
  status: 'active',
  period: 0,
  hang:   '' as '' | 'before-write' | 'after-write',
  dbDown: false,
  resets: 0,
  lookups: 0,
  sent:   [] as { html: string; key?: string }[],
  sendResult: { data: { id: 'em_1' }, error: null } as any,
  beforeWrite: null as null | (() => void),
}))

vi.mock('@/lib/stripe', () => ({
  stripe: {
    webhooks: { constructEvent: (body: string) => JSON.parse(body) },
    subscriptions: {
      retrieve: vi.fn(async () => {
        if (t.hang === 'before-write') return new Promise(() => {})
        return {
          id: 'sub_1', customer: 'cus_1', status: t.status, created: 1, cancel_at_period_end: false,
          current_period_start: t.period, current_period_end: t.period + 2_678_400, items: { data: [{ price: { id: 'price_growth' } }] },
        }
      }),
      list: vi.fn(async () => ({ data: [], has_more: false })),
    },
  },
}))
vi.mock('@/lib/prisma', async () => {
  const { eventStore } = await import('./helpers/stripe-event-store')
  const prisma: any = {
    stripeEvent: {
      ...eventStore.table,
      updateMany: async (args: any) => {
        if (t.dbDown) throw new Error('database down')
        if (t.hang === 'after-write' && args.data.status === 'PROCESSED') return new Promise(() => {})
        return eventStore.table.updateMany(args)
      },
    },
    subscription: {
      findUnique: async () => (t.row ? { ...t.row } : null),
      updateMany: async ({ where, data }: any) => {
        t.beforeWrite?.()
        if (t.row.stripeSubscriptionId !== where.stripeSubscriptionId) return { count: 0 }
        if (data.qbrCount === 0) t.resets++
        t.row = { ...t.row, ...data }
        return { count: 1 }
      },
    },
    workspace: { findUnique: async () => { t.lookups++; return { members: [{ user: { email: 'owner@example.test' } }] } } },
  }
  prisma.$transaction = eventStore.transactionFor(prisma)
  return { prisma }
})
vi.mock('resend', () => ({
  Resend: class { emails = { send: async (mail: any, options?: any) => { t.sent.push({ html: mail.html, key: options?.idempotencyKey }); return t.sendResult } } },
}))

import { POST, maxDuration } from '@/app/api/webhooks/stripe/route'
import { CLAIM_LEASE_MS, ClaimLostError, claimEvent, completeClaim, failClaim, withClaimedWorkspace } from '@/lib/billing/webhook-claims'
import { formatGraceDeadline, getEffectivePlan, getPaymentWarningMessage } from '@/lib/subscription-access'

const NOW = new Date('2027-02-10T12:00:00Z'), MIN = 60_000, DAY = 24 * 60 * MIN
const OLD_PERIOD = Date.parse('2027-01-10T12:00:00Z') / 1000, NEW_PERIOD = NOW.getTime() / 1000

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {})
  process.env.STRIPE_PRICE_GROWTH = 'price_growth'
  eventStore.clear()
  Object.assign(t, {
    status: 'active', period: NEW_PERIOD, hang: '', dbDown: false, resets: 0, lookups: 0, sent: [], beforeWrite: null,
    sendResult: { data: { id: 'em_1' }, error: null },
    row: {
      workspaceId: 'ws_1', stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', plan: 'GROWTH', status: 'active', stripeStatus: 'active',
      qbrCount: 7, exportCount: 3, periodStart: new Date(OLD_PERIOD * 1000), pastDueAt: null, graceEndsAt: null, cancelAtPeriodEnd: false,
    },
  })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); delete process.env.STRIPE_PRICE_GROWTH })

const invoice = { id: 'in_1', customer: 'cus_1', subscription: 'sub_1', billing_reason: 'subscription_cycle' }
const events = {
  paid:    (id = 'evt_paid')    => ({ id, type: 'invoice.paid',                  data: { object: invoice } }),
  failed:  (id = 'evt_failed')  => ({ id, type: 'invoice.payment_failed',        data: { object: invoice } }),
  updated: (id = 'evt_updated') => ({ id, type: 'customer.subscription.updated', data: { object: { id: 'sub_1', customer: 'cus_1' } } }),
  deleted: (id = 'evt_deleted') => ({ id, type: 'customer.subscription.deleted', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'canceled' } } }),
}
const deliver = (event: any) => POST({ text: async () => JSON.stringify(event), headers: { get: () => 'sig' } } as any)
const pass    = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms))
async function killed(event: any, at: 'before-write' | 'after-write') {
  t.hang = at
  void deliver(event)
  await vi.advanceTimersByTimeAsync(5)
  t.hang = ''
}

describe('recovery of an interrupted event', () => {
  it('the route can never run as long as its claim lasts', () => {
    expect(maxDuration * 1000).toBeLessThan(CLAIM_LEASE_MS)
  })

  it('killed before the write: 503 while the claim is fresh, then applied exactly once', async () => {
    await killed(events.paid(), 'before-write')
    pass(MIN)
    expect((await deliver(events.paid())).status).toBe(503)
    expect(t.row.qbrCount).toBe(7)

    pass(CLAIM_LEASE_MS)
    expect((await deliver(events.paid())).status).toBe(200)
    expect(t.row.qbrCount).toBe(0)
    expect(t.resets).toBe(1)
    expect(eventStore.rows.get('evt_paid')).toMatchObject({ status: 'PROCESSED', retryCount: 1 })
  })

  it('killed after the write: the retry does not reset usage created since', async () => {
    await killed(events.paid(), 'after-write')
    expect(t.resets).toBe(1)
    t.row.qbrCount = 2
    pass(CLAIM_LEASE_MS + MIN)
    expect((await deliver(events.paid())).status).toBe(200)
    expect(t.row.qbrCount).toBe(2)
    expect(t.resets).toBe(1)
  })

  it('killed after the email: same deadline, and the repeat carries the same key', async () => {
    t.status = 'past_due'
    await killed(events.failed(), 'after-write')
    const { graceEndsAt } = t.row
    pass(CLAIM_LEASE_MS + MIN)
    expect((await deliver(events.failed())).status).toBe(200)
    expect(t.row.graceEndsAt).toEqual(graceEndsAt)
    expect(t.sent).toHaveLength(2)
    expect(t.sent[1]).toEqual(t.sent[0])
    expect(t.sent[0].key).toBe('payment-failed/evt_failed/grace')
  })

  it('a cancellation whose completion was lost still ends on Free', async () => {
    await killed(events.deleted(), 'after-write')
    pass(CLAIM_LEASE_MS + MIN)
    expect((await deliver(events.deleted())).status).toBe(200)
    expect(t.row).toMatchObject({ plan: 'FREE', stripeSubscriptionId: null })
  })

  it('database down so FAILED cannot be saved: 500, then recovered', async () => {
    t.dbDown = true
    expect((await deliver(events.paid())).status).toBe(500)
    expect(eventStore.rows.get('evt_paid')?.status).toBe('PROCESSING')
    t.dbDown = false
    pass(CLAIM_LEASE_MS + MIN)
    expect((await deliver(events.paid())).status).toBe(200)
    expect(t.resets).toBe(1)
  })

  it('PROCESSED never runs again, however late', async () => {
    await deliver(events.paid())
    t.row.qbrCount = 4
    pass(30 * DAY)
    expect(await (await deliver(events.paid())).json()).toEqual({ received: true, idempotent: true })
    expect(t.row.qbrCount).toBe(4)
  })
})

describe('only one worker applies an event', () => {
  it('two simultaneous deliveries: one runs, the other gets 503', async () => {
    t.status = 'past_due'
    const responses = await Promise.all([deliver(events.failed()), deliver(events.failed())])
    expect(responses.map(r => r.status).sort()).toEqual([200, 503])
    expect(t.lookups).toBe(1)
  })

  it('several retries of an abandoned event: exactly one takes it over', async () => {
    eventStore.seed('evt_x', 'PROCESSING', { updatedAt: new Date(NOW.getTime() - CLAIM_LEASE_MS - 1) })
    const results = await Promise.all(Array.from({ length: 5 }, () => claimEvent('evt_x', 'invoice.paid')))
    expect(results.filter(r => r.kind === 'claimed')).toHaveLength(1)
    expect(eventStore.rows.get('evt_x')?.retryCount).toBe(1)
  })

  it('an expired worker that wakes up after a takeover cannot write, complete or fail the event', async () => {
    const first = await claimEvent('evt_x', 'invoice.paid')
    pass(CLAIM_LEASE_MS + 1)
    const second = await claimEvent('evt_x', 'invoice.paid')
    if (first.kind !== 'claimed' || second.kind !== 'claimed') throw new Error('both should have claimed')

    const work = vi.fn(async () => {})
    await expect(withClaimedWorkspace(first.claim, 'ws_1', work)).rejects.toBeInstanceOf(ClaimLostError)
    expect(work).not.toHaveBeenCalled()
    await expect(completeClaim(first.claim)).rejects.toBeInstanceOf(ClaimLostError)
    await failClaim(first.claim, 'late failure')
    expect(eventStore.rows.get('evt_x')).toMatchObject({ status: 'PROCESSING', retryCount: 1 })

    await completeClaim(second.claim)
    expect(eventStore.rows.get('evt_x')?.status).toBe('PROCESSED')
  })

  it('writing renews the claim, so a slow but living worker is not taken over', async () => {
    const claimed = await claimEvent('evt_x', 'invoice.paid')
    if (claimed.kind !== 'claimed') throw new Error('not claimed')
    pass(CLAIM_LEASE_MS - MIN)
    await withClaimedWorkspace(claimed.claim, 'ws_1', async () => {})
    pass(2 * MIN)
    expect((await claimEvent('evt_x', 'invoice.paid')).kind).toBe('busy')
  })
})

describe('seven-day grace period', () => {
  const access = () => getEffectivePlan(t.row)

  it.each([['updated', 'failed'], ['failed', 'updated']] as const)('%s first: Growth never drops and the deadline is exactly 7 days', async (first, second) => {
    t.status = 'past_due'
    await deliver(events[first]())
    expect(access()).toBe('GROWTH')
    const deadline = t.row.graceEndsAt
    expect(deadline.getTime() - NOW.getTime()).toBe(7 * DAY)

    pass(2 * 60 * MIN)
    await deliver(events[second]())
    expect(access()).toBe('GROWTH')
    expect(t.row.graceEndsAt).toEqual(deadline)
    expect(t.sent).toHaveLength(1)
    expect(t.sent[0].html).toContain('February 17, 2027 at 12:00 PM UTC')
  })

  it('retries repeat the original deadline, and after it say that access has ended', async () => {
    t.status = 'past_due'
    await deliver(events.failed('evt_1'))
    const deadline = t.row.graceEndsAt
    pass(3 * DAY)
    await deliver(events.failed('evt_2'))
    expect(t.row.graceEndsAt).toEqual(deadline)
    expect(t.sent[1].html).toContain('February 17, 2027')

    pass(4 * DAY)
    expect(access()).toBe('FREE')
    await deliver(events.failed('evt_3'))
    expect(access()).toBe('FREE')
    expect(t.sent[2].html).toContain('no grace period left for this payment')
    expect(t.sent[2].html).not.toContain('stays active')
  })

  it('Stripe giving up early (unpaid) keeps the promised deadline, then ends access', async () => {
    t.status = 'past_due'
    await deliver(events.failed('evt_1'))
    const deadline = t.row.graceEndsAt
    pass(3 * DAY)
    t.status = 'unpaid'
    await deliver(events.updated())
    await deliver(events.failed('evt_2'))
    expect(t.row).toMatchObject({ stripeStatus: 'unpaid', graceEndsAt: deadline })
    expect(access()).toBe('GROWTH')
    expect(getPaymentWarningMessage(t.row)).toContain('by February 17, 2027')
    expect(t.sent[1].html).toContain('stays active until')

    pass(4 * DAY)
    expect(access()).toBe('FREE')
    expect(getPaymentWarningMessage(t.row)).toContain('unpaid balance')
  })

  it('unpaid without a grace period gives no paid access', async () => {
    t.status = 'unpaid'
    await deliver(events.updated())
    expect(access()).toBe('FREE')
  })

  it('a failure processed after the customer has paid changes nothing and sends nothing', async () => {
    t.status = 'active'
    const before = { ...t.row }
    expect((await deliver(events.failed())).status).toBe(200)
    expect(t.row).toEqual(before)
    expect(t.sent).toHaveLength(0)
  })

  it('recovery clears the warning; a later failure starts a new full period', async () => {
    t.status = 'past_due'
    await deliver(events.failed('evt_1'))
    expect(getPaymentWarningMessage(t.row)).toContain('by February 17, 2027 at 12:00 PM UTC')
    t.status = 'active'
    await deliver(events.paid())
    expect(getPaymentWarningMessage(t.row)).toBeNull()
    expect(t.row).toMatchObject({ pastDueAt: null, graceEndsAt: null })

    pass(20 * DAY)
    t.status = 'past_due'
    await deliver(events.updated('evt_later'))
    expect(t.row.graceEndsAt.getTime() - Date.now()).toBe(7 * DAY)
  })

  it('dates left over from a settled failure do not shorten a new period', async () => {
    t.row = { ...t.row, pastDueAt: new Date(NOW.getTime() - 40 * DAY), graceEndsAt: new Date(NOW.getTime() - 33 * DAY) }
    t.status = 'past_due'
    await deliver(events.failed())
    expect(access()).toBe('GROWTH')
    expect(t.row.graceEndsAt.getTime() - NOW.getTime()).toBe(7 * DAY)
  })

  it('paying one invoice while the subscription is still past due keeps the deadline', async () => {
    t.status = 'past_due'
    await deliver(events.failed())
    const deadline = t.row.graceEndsAt
    await deliver(events.paid())
    expect(t.row.graceEndsAt).toEqual(deadline)
    expect(access()).toBe('GROWTH')
  })

  it.each(['incomplete', 'canceled', 'incomplete_expired'])('a failure on a %s subscription starts no grace and sends no email', async (status) => {
    t.status = status
    const before = { ...t.row }
    expect((await deliver(events.failed())).status).toBe(200)
    expect(t.row).toEqual(before)
    expect(t.sent).toHaveLength(0)
  })

  it('an email Resend rejects is logged, and the grace period stands', async () => {
    t.status = 'past_due'
    t.sendResult = { data: null, error: { message: 'domain not verified' } }
    expect((await deliver(events.failed())).status).toBe(200)
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).toMatch(/Payment failed email NOT sent for workspace ws_1 \(evt_failed\): domain not verified/)
    expect(access()).toBe('GROWTH')
  })

  it('the deadline is written in UTC', () => {
    expect(formatGraceDeadline(new Date('2027-01-04T17:05:00Z'))).toBe('January 4, 2027 at 5:05 PM UTC')
  })
})
