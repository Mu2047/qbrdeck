// In-memory StripeEvent table for webhook tests, with the semantics the claim
// logic depends on: a unique stripeEventId and conditional updateMany.
export interface EventRow {
  stripeEventId: string
  status:        string
  retryCount:    number
  updatedAt:     Date
  errorMessage?: string | null
  [key: string]: unknown
}

export function createStripeEventStore() {
  const rows = new Map<string, EventRow>()
  let last: string | null = null

  const matches = (row: EventRow, where: any) =>
    (where.status     === undefined || row.status === where.status) &&
    (where.retryCount === undefined || row.retryCount === where.retryCount) &&
    (where.updatedAt  === undefined || row.updatedAt < where.updatedAt.lt)

  const table = {
    findUnique: async ({ where }: any) => {
      const row = rows.get(where.stripeEventId)
      return row ? { ...row } : null
    },
    create: async ({ data }: any) => {
      if (rows.has(data.stripeEventId)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      rows.set(data.stripeEventId, { retryCount: 0, updatedAt: new Date(), ...data })
      last = data.stripeEventId
      return data
    },
    updateMany: async ({ where, data }: any) => {
      const row = rows.get(where.stripeEventId)
      if (!row || !matches(row, where)) return { count: 0 }
      rows.set(where.stripeEventId, { ...row, updatedAt: new Date(), ...data })
      last = where.stripeEventId
      return { count: 1 }
    },
  }

  return {
    rows,
    table,
    // A transaction without rollback or locking: enough for single deliveries.
    transactionFor: (prisma: any) => async (fn: (tx: any) => unknown) => fn({ ...prisma, $queryRaw: async () => [] }),
    seed: (stripeEventId: string, status: string, extra: Partial<EventRow> = {}) =>
      rows.set(stripeEventId, { stripeEventId, status, retryCount: 0, updatedAt: new Date(), ...extra }),
    clear:     () => { rows.clear(); last = null },
    lastStatus: () => (last ? rows.get(last)?.status : undefined),
    lastError:  () => (last ? rows.get(last)?.errorMessage : undefined),
  }
}

// Shared by a test file and its vi.mock factories; vitest gives every test
// file its own copy.
export const eventStore = createStripeEventStore()
