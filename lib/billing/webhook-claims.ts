import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { lockWorkspaceRow } from '@/lib/workspace-lock'

// ─── Who may process a Stripe event ─────────────────────────────────────────
// One StripeEvent row per event. Claiming it moves it to PROCESSING; the row
// ends PROCESSED or FAILED. A run that is killed (crash, timeout, lost
// database) leaves PROCESSING behind, so a claim is only a LEASE: once it is
// old enough, Stripe's next delivery takes the event over.
//
// retryCount is the fencing token. Every claim increases it, and every write
// made for an event first proves, in the same transaction, that the token is
// still the current one. A slow worker whose lease was taken over therefore
// cannot write anything, however late it wakes up.

// Must stay well above the route's maxDuration (60 seconds).
export const CLAIM_LEASE_MS = 5 * 60 * 1000

export interface EventClaim {
  stripeEventId: string
  attempt:       number
}

export type ClaimResult =
  | { kind: 'claimed'; claim: EventClaim }
  | { kind: 'done' }  // already PROCESSED
  | { kind: 'busy' }  // another delivery holds it: Stripe must retry later

export class ClaimLostError extends Error {
  constructor(claim: EventClaim) {
    super(`claim ${claim.attempt} on event ${claim.stripeEventId} was taken over; nothing further is written`)
    this.name = 'ClaimLostError'
  }
}

export async function claimEvent(stripeEventId: string, eventType: string): Promise<ClaimResult> {
  let row = await prisma.stripeEvent.findUnique({ where: { stripeEventId } })

  if (!row) {
    try {
      await prisma.stripeEvent.create({
        data: { stripeEventId, eventType, status: 'PROCESSING', retryCount: 0, receivedAt: new Date() },
      })
      return { kind: 'claimed', claim: { stripeEventId, attempt: 0 } }
    } catch (err: any) {
      // Another delivery of the same event inserted it first.
      if (err?.code !== 'P2002') throw err
      row = await prisma.stripeEvent.findUnique({ where: { stripeEventId } })
      if (!row) return { kind: 'busy' }
    }
  }

  if (row.status === 'PROCESSED') return { kind: 'done' }

  const staleBefore = new Date(Date.now() - CLAIM_LEASE_MS)
  if (row.status === 'PROCESSING' && row.updatedAt >= staleBefore) return { kind: 'busy' }

  // Compare-and-swap on the token just read: of several deliveries, one wins.
  const attempt = row.retryCount + 1
  const taken = await prisma.stripeEvent.updateMany({
    where: {
      stripeEventId,
      status:     row.status,
      retryCount: row.retryCount,
      ...(row.status === 'PROCESSING' ? { updatedAt: { lt: staleBefore } } : {}),
    },
    data: { status: 'PROCESSING', retryCount: attempt, updatedAt: new Date() },
  })
  return taken.count === 1 ? { kind: 'claimed', claim: { stripeEventId, attempt } } : { kind: 'busy' }
}

const heldBy = (claim: EventClaim) => ({
  stripeEventId: claim.stripeEventId,
  status:        'PROCESSING' as const,
  retryCount:    claim.attempt,
})

// Runs `work` in one transaction that (1) proves the claim is still held,
// renews it and keeps its row locked, so no takeover can happen before commit,
// and (2) holds the Workspace row lock, so different events for one workspace
// (and its Checkout) run one after another. Read Stripe's current state INSIDE
// `work`: whoever runs last then also writes the newest state.
//
// Lock order is always event, then workspace. Emails and other effects that
// cannot be rolled back belong after this returns.
export async function withClaimedWorkspace<T>(
  claim: EventClaim,
  workspaceId: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    const held = await tx.stripeEvent.updateMany({ where: heldBy(claim), data: { updatedAt: new Date() } })
    if (held.count !== 1) throw new ClaimLostError(claim)
    await lockWorkspaceRow(tx, workspaceId)
    return work(tx)
  }, { maxWait: 10_000, timeout: 15_000 })
}

// Ends a claim. Throws ClaimLostError instead of overwriting a newer owner.
export async function completeClaim(claim: EventClaim): Promise<void> {
  const ended = await prisma.stripeEvent.updateMany({
    where: heldBy(claim),
    data:  { status: 'PROCESSED', processedAt: new Date(), errorMessage: null },
  })
  if (ended.count !== 1) throw new ClaimLostError(claim)
}

// Never throws: if even this cannot be saved, the row stays PROCESSING and the
// lease lets a later delivery take over.
export async function failClaim(claim: EventClaim, errorMessage: string): Promise<void> {
  try {
    await prisma.stripeEvent.updateMany({ where: heldBy(claim), data: { status: 'FAILED', errorMessage } })
  } catch (err: any) {
    console.error(`[webhook] could not record FAILED for ${claim.stripeEventId}; it becomes retryable when its claim expires: ${err?.message}`)
  }
}
