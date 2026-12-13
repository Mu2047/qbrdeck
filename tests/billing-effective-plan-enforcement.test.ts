import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'fs'
import { join, relative } from 'path'

// Effective-plan ENFORCEMENT: an incomplete, expired or otherwise unpaid
// subscription must get FREE limits and features, exactly as the UI shows.
// EXECUTABLE: effectivePlanOf, and the POST /api/clients capacity gate with
// Clerk, Prisma, the workspace lock and resolver mocked (no database).
// SOURCE SWEEP: no app/ or lib/ code gates on the stored `plan` directly.

const mocks = vi.hoisted(() => ({
  auth:                   vi.fn(),
  getWorkspaceMembership: vi.fn(),
  lockWorkspaceRow:       vi.fn(),
  txSubscriptionFind:     vi.fn(),
  txClientCount:          vi.fn(),
  txClientCreate:         vi.fn(),
}))

vi.mock('@clerk/nextjs/server', () => ({ auth: mocks.auth }))
vi.mock('@/lib/workspace', () => ({ getWorkspaceMembership: mocks.getWorkspaceMembership }))
vi.mock('@/lib/workspace-lock', () => ({ lockWorkspaceRow: mocks.lockWorkspaceRow }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    $transaction: async (fn: (tx: any) => unknown) => fn({
      subscription: { findUnique: mocks.txSubscriptionFind },
      client:       { count: mocks.txClientCount, create: mocks.txClientCreate },
    }),
  },
}))

import { POST as createClient } from '@/app/api/clients/route'
import { effectivePlanOf, SUBSCRIPTION_ACCESS_SELECT, type SubscriptionAccess } from '@/lib/subscription-access'

const DAY_MS = 24 * 60 * 60 * 1000

function row(plan: string, stripeStatus: string | null, extra: Partial<SubscriptionAccess> = {}): SubscriptionAccess {
  return { plan: plan as any, status: stripeStatus ?? 'active', stripeStatus, pastDueAt: null, graceEndsAt: null, cancelAtPeriodEnd: false, ...extra }
}

describe('effectivePlanOf — the canonical policy every gate now uses', () => {
  it.each([
    ['no Subscription row',                  null,                                          'FREE'],
    ['stale SOLO + incomplete_expired',      row('SOLO', 'incomplete_expired'),              'FREE'],
    ['SOLO + incomplete (unpaid first try)', row('SOLO', 'incomplete'),                      'FREE'],
    ['GROWTH + canceled',                    row('GROWTH', 'canceled'),                      'FREE'],
    ['active SOLO',                          row('SOLO', 'active'),                          'SOLO'],
    ['trialing GROWTH',                      row('GROWTH', 'trialing'),                      'GROWTH'],
    ['AGENCY scheduled to cancel (active)',  row('AGENCY', 'active', { cancelAtPeriodEnd: true }), 'AGENCY'],
    ['past_due inside grace',                row('GROWTH', 'past_due', { pastDueAt: new Date(), graceEndsAt: new Date(Date.now() + DAY_MS) }), 'GROWTH'],
    ['past_due after grace',                 row('GROWTH', 'past_due', { pastDueAt: new Date(0), graceEndsAt: new Date(Date.now() - DAY_MS) }), 'FREE'],
    ['legacy row: stripeStatus null, status active', row('SOLO', null),                      'SOLO'],
  ])('%s → %s', (_label, sub, expected) => {
    expect(effectivePlanOf(sub as SubscriptionAccess | null)).toBe(expected)
  })

  it('SUBSCRIPTION_ACCESS_SELECT selects exactly the fields the policy reads', () => {
    expect(Object.keys(SUBSCRIPTION_ACCESS_SELECT).sort()).toEqual(
      ['cancelAtPeriodEnd', 'graceEndsAt', 'pastDueAt', 'plan', 'status', 'stripeStatus'],
    )
  })
})

describe('POST /api/clients capacity gate uses the effective plan', () => {
  function request() {
    return { json: async () => ({ name: 'New Client' }) } as any
  }

  beforeEach(() => {
    mocks.auth.mockReturnValue({ userId: 'clerk_owner' })
    mocks.getWorkspaceMembership.mockResolvedValue({ workspaceId: 'ws_1', role: 'OWNER' })
    mocks.lockWorkspaceRow.mockResolvedValue(undefined)
    mocks.txClientCreate.mockResolvedValue({ id: 'client_new', name: 'New Client' })
  })
  afterEach(() => vi.clearAllMocks())

  it('stale SOLO + incomplete_expired at 2 clients → FREE limit (2) → 403 CLIENT_LIMIT_REACHED', async () => {
    mocks.txSubscriptionFind.mockResolvedValue(row('SOLO', 'incomplete_expired'))
    mocks.txClientCount.mockResolvedValue(2)
    const res = await createClient(request())
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'CLIENT_LIMIT_REACHED' })
    expect(mocks.txClientCreate).not.toHaveBeenCalled()
  })

  it('the fresh read under the lock selects the access fields for this workspace only', async () => {
    mocks.txSubscriptionFind.mockResolvedValue(row('SOLO', 'incomplete_expired'))
    mocks.txClientCount.mockResolvedValue(2)
    await createClient(request())
    expect(mocks.lockWorkspaceRow).toHaveBeenCalledBefore(mocks.txSubscriptionFind)
    expect(mocks.txSubscriptionFind).toHaveBeenCalledWith({ where: { workspaceId: 'ws_1' }, select: SUBSCRIPTION_ACCESS_SELECT })
  })

  it('active SOLO at 2 clients keeps paid capacity (10) → client created', async () => {
    mocks.txSubscriptionFind.mockResolvedValue(row('SOLO', 'active'))
    mocks.txClientCount.mockResolvedValue(2)
    const res = await createClient(request())
    expect(res.status).toBeLessThan(300)
    expect(mocks.txClientCreate).toHaveBeenCalledTimes(1)
  })

  it('scheduled cancellation keeps paid capacity until the subscription ends', async () => {
    mocks.txSubscriptionFind.mockResolvedValue(row('SOLO', 'active', { cancelAtPeriodEnd: true }))
    mocks.txClientCount.mockResolvedValue(5)
    const res = await createClient(request())
    expect(res.status).toBeLessThan(300)
  })
})

describe('no gate reads the stored plan directly (SOURCE SWEEP)', () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) return sourceFiles(p)
      return /\.(ts|tsx)$/.test(name) ? [p] : []
    })
  }

  // Display/ownership reads that are NOT entitlement gates:
  //  - lib/subscription-access.ts implements the policy itself;
  //  - lib/billing/checkout-request.ts is the duplicate-Checkout guard;
  //  - lib/workspace.ts copies the row into WorkspaceContext;
  //  - the Stripe webhook WRITES the plan and reads the stored one only to
  //    decide whether a paid entitlement is starting (usage reset).
  const ALLOWED = new Set([
    'lib/subscription-access.ts', 'lib/billing/checkout-request.ts', 'lib/workspace.ts', 'app/api/webhooks/stripe/route.ts',
  ])

  it('app/ and lib/ have no `subscription?.plan ?? \'FREE\'` / `select: { plan: true }` gate left', () => {
    const root = process.cwd()
    const offenders = [...sourceFiles(join(root, 'app')), ...sourceFiles(join(root, 'lib'))]
      .map(p => ({ rel: relative(root, p).replace(/\\/g, '/'), src: readFileSync(p, 'utf8') }))
      .filter(f => !ALLOWED.has(f.rel))
      .filter(f => /subscription\??\.plan\s*\?\?\s*'FREE'/.test(f.src) || /select:\s*\{\s*plan:\s*true\s*\}/.test(f.src))
      .map(f => f.rel)
    expect(offenders).toEqual([])
  })

  it.each([
    'app/api/analytics/route.ts',
    'app/api/clients/route.ts',
    'app/api/generate-qbr/route.ts',
    'app/api/onboarding/client/route.ts',
    'app/api/onboarding/qbr/route.ts',
    'app/api/onboarding/share/route.ts',
    'app/api/qbrs/[qbrId]/route.ts',
    'app/api/qbrs/[qbrId]/send/route.ts',
    'app/api/upload-logo/route.ts',
    'app/api/workspace/route.ts',
    'app/api/workspace/invite/route.ts',
    'app/api/workspace/invite/accept/route.ts',
    'app/onboarding/[step]/page.tsx',
    'app/portal/[token]/page.tsx',
    'lib/qbr-export.ts',
  ])('%s gates through effectivePlanOf', (rel) => {
    const src = readFileSync(join(process.cwd(), rel), 'utf8')
    expect(src).toMatch(/effectivePlanOf\(/)
  })
})
