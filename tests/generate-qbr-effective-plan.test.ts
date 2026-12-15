import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The monthly QBR quota must follow the EFFECTIVE plan (lib/subscription-access)
// like every other limit. A lapsed subscription keeps its paid `plan` in the
// row, so reading that column directly left unlimited AI generation available
// to a workspace whose grace period was over.
//
// Clerk and Prisma are mocked. Generation is stopped right after the quota
// reservation (the workspace lookup fails), so no AI call is ever made.

const mocks = vi.hoisted(() => ({
  row:             null as any,
  txUpdate:        vi.fn(),
  txCreate:        vi.fn(),
  workspaceLookup: vi.fn(),
}))

vi.mock('@clerk/nextjs/server', () => ({ auth: () => ({ userId: 'clerk_owner' }) }))
vi.mock('@/lib/workspace', () => ({
  getWorkspaceMembership: vi.fn(async () => ({ workspaceId: 'ws_a', role: 'OWNER', subscription: mocks.row })),
}))
vi.mock('@/lib/prisma', () => {
  const tx = {
    $queryRaw:    vi.fn(async () => []),
    subscription: { findUnique: vi.fn(async () => mocks.row), update: mocks.txUpdate, create: mocks.txCreate },
  }
  return {
    prisma: {
      client:       { findFirst: vi.fn(async () => ({ id: 'client_1', name: 'Acme', workspaceId: 'ws_a' })) },
      workspace:    { findUnique: mocks.workspaceLookup, findUniqueOrThrow: mocks.workspaceLookup },
      $transaction: async (fn: (t: any) => unknown) => fn(tx),
    },
  }
})

import { POST } from '@/app/api/generate-qbr/route'

const DAY = 24 * 60 * 60 * 1000
const ago = (days: number) => new Date(Date.now() - days * DAY)

function row(plan: string, stripeStatus: string, qbrCount: number, overrides: Record<string, any> = {}) {
  return {
    workspaceId: 'ws_a', plan, status: stripeStatus, stripeStatus, qbrCount, exportCount: 0, periodStart: new Date(),
    pastDueAt: null, graceEndsAt: null, cancelAtPeriodEnd: false, ...overrides,
  }
}

async function generate() {
  const res = await POST({ json: async () => ({ clientId: 'client_1', quarter: '4', year: 2026 }) } as any)
  return { status: res.status, data: await res.json() }
}

const reserved = () => mocks.txUpdate.mock.calls.some(([args]) => args.data?.qbrCount?.increment === 1)

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.workspaceLookup.mockRejectedValue(new Error('stop after the quota reservation'))
})
afterEach(() => { vi.clearAllMocks(); vi.restoreAllMocks() })

describe('generate-qbr quota follows the effective plan', () => {
  it.each([
    ['SOLO',   'past_due, grace over', row('SOLO',   'past_due', 3, { pastDueAt: ago(10), graceEndsAt: ago(3) })],
    ['GROWTH', 'past_due, grace over', row('GROWTH', 'past_due', 3, { pastDueAt: ago(10), graceEndsAt: ago(3) })],
    ['GROWTH', 'unpaid',               row('GROWTH', 'unpaid',   3)],
    ['AGENCY', 'paused',               row('AGENCY', 'paused',   3)],
  ])('%s %s: held to the FREE limit, nothing reserved', async (_plan, _state, sub) => {
    mocks.row = sub
    const { status, data } = await generate()
    expect(status).toBe(403)
    expect(data).toMatchObject({ error: 'LIMIT_REACHED', plan: 'FREE', max: 3 })
    expect(reserved()).toBe(false)
  })

  it.each([
    ['SOLO active, under 20',                row('SOLO',   'active', 19)],
    ['GROWTH active (unlimited)',            row('GROWTH', 'active', 500)],
    ['AGENCY active (unlimited)',            row('AGENCY', 'active', 500)],
    ['GROWTH past_due within grace',         row('GROWTH', 'past_due', 500, { pastDueAt: ago(1), graceEndsAt: new Date(Date.now() + 6 * DAY) })],
    ['AGENCY canceling at period end',       row('AGENCY', 'active', 500, { cancelAtPeriodEnd: true })],
    ['FREE, under 3',                        row('FREE',   'active', 2)],
  ])('%s: still allowed', async (_label, sub) => {
    mocks.row = sub
    await generate()
    expect(reserved()).toBe(true)
  })

  it('SOLO active at 20: limited as SOLO', async () => {
    mocks.row = row('SOLO', 'active', 20)
    const { status, data } = await generate()
    expect(status).toBe(403)
    expect(data).toMatchObject({ plan: 'SOLO', max: 20 })
  })
})
