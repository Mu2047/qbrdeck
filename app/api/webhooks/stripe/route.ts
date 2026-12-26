import { NextRequest, NextResponse } from 'next/server'
import { stripe } from '@/lib/stripe'
import { prisma } from '@/lib/prisma'
import { PAYMENT_GRACE_PERIOD_DAYS, formatGraceDeadline } from '@/lib/subscription-access'
import { getSubscriptionPeriod } from '@/lib/stripe-subscription-period'
import { resolvePlanFromStripePrice } from '@/lib/billing/regional-prices'
import { resolveInvoiceSubscription } from '@/lib/stripe-invoice-subscription'
import { expireOtherOpenCheckoutSessions } from '@/lib/billing/checkout-sessions'
import { reportDuplicateSubscription } from '@/lib/billing/duplicate-subscription'
import {
  ClaimLostError, claimEvent, completeClaim, failClaim, withClaimedWorkspace, type EventClaim,
} from '@/lib/billing/webhook-claims'
import type { Prisma } from '@prisma/client'
import type Stripe from 'stripe'

// A run may never outlive its claim on the event (see lib/billing/webhook-claims.ts).
export const maxDuration = 60

// Plan comes ONLY from an approved Stripe Price mapping (any region/currency
// of a plan resolves to that one plan). An unknown or missing Price throws
// BEFORE any Subscription write, so the event is marked FAILED, Stripe
// retries, and the workspace keeps its current plan — it is never silently
// downgraded to FREE. A paid workspace returns to FREE only when its CURRENT
// subscription reaches a terminal status (deleted/canceled, incomplete_expired).
function getPlanFromPriceId(priceId?: string): 'SOLO' | 'GROWTH' | 'AGENCY' {
  return resolvePlanFromStripePrice(priceId)
}

// Statuses whose Price sets the stored plan — unchanged from before: access
// within them (grace, unpaid, paused) is decided by lib/subscription-access.
// Stripe reads made while the workspace row is locked. Creating clients and
// QBRs waits on that lock and gives up after 5 seconds, so a slow Stripe must
// fail the event (Stripe redelivers it) rather than hold the lock.
const LOCKED_READ = { timeout: 3_000, maxNetworkRetries: 0 }

const PLAN_BEARING_STATUSES = new Set<string>(['active', 'trialing', 'past_due', 'unpaid', 'paused'])
// The first invoice has not been paid: the subscription is recorded (so a
// duplicate Checkout stays blocked) but it grants no paid plan yet.
const PRE_PAYMENT_STATUSES  = new Set<string>(['incomplete'])

// The Price is resolved FIRST so an unknown Price still fails closed whatever
// the status. An unknown status also throws (event FAILED, Stripe retries,
// stored plan kept) rather than guessing an entitlement.
function planForSubscription(sub: Stripe.Subscription, priceId?: string): 'FREE' | 'SOLO' | 'GROWTH' | 'AGENCY' {
  const pricePlan = getPlanFromPriceId(priceId)
  if (PLAN_BEARING_STATUSES.has(sub.status)) return pricePlan
  if (PRE_PAYMENT_STATUSES.has(sub.status))  return 'FREE'
  throw new Error(`Unrecognized Stripe subscription status "${sub.status}" for ${sub.id}`)
}

// Resolves which workspace a Stripe event belongs to. Tries the DB join
// first; falls back to the Stripe customer's own metadata if the local
// row is missing or its stripeCustomerId has drifted.
async function resolveWorkspaceId(customerId: string): Promise<string | null> {
  const existing = await prisma.subscription.findUnique({
    where: { stripeCustomerId: customerId },
    select: { workspaceId: true },
  })
  if (existing) return existing.workspaceId

  const customer = await stripe.customers.retrieve(customerId)
  if (customer.deleted) return null

  return (customer as Stripe.Customer).metadata?.workspaceId ?? null
}

// ─── Subscription authority ─────────────────────────────────────────────────
// Webhooks arrive late, retried and out of order. The workspace's stored
// stripeSubscriptionId is the current owner; an event for any other
// subscription may only replace it when Stripe's CURRENT state proves the
// incoming subscription is live and strictly newer AND the stored one no
// longer bills (a still-billing one makes the incoming a reported duplicate,
// see decideAuthority). Anything uncertain fails
// closed: either a no-op (stored state kept) or a thrown error (event FAILED,
// Stripe retries) — never a downgrade or an overwrite.

const LIVE_STATUSES     = new Set<string>(['active', 'trialing'])
const TERMINAL_STATUSES = new Set<string>(['canceled', 'incomplete_expired'])

async function loadStored(tx: Prisma.TransactionClient, workspaceId: string): Promise<{ exists: boolean; storedId: string | null }> {
  const row = await tx.subscription.findUnique({
    where:  { workspaceId },
    select: { stripeSubscriptionId: true },
  })
  return { exists: !!row, storedId: row?.stripeSubscriptionId ?? null }
}

// Not-found → null (the stored subscription is gone). Any other Stripe error
// throws, so an outage can never be mistaken for "stored subscription gone".
async function retrieveSubscriptionOrNull(id: string): Promise<Stripe.Subscription | null> {
  try {
    return await stripe.subscriptions.retrieve(id, LOCKED_READ)
  } catch (err: any) {
    if (err?.code === 'resource_missing' || err?.statusCode === 404) return null
    throw err
  }
}

type Authority =
  | { apply: true }
  | { apply: false; reason: 'terminal' | 'not-live' | 'older' | 'tie' | 'duplicate' }

// `incoming` must be Stripe's current copy, never a raw webhook payload.
// Stripe `created` has 1-second resolution: only STRICTLY newer replaces the
// stored subscription; an equal timestamp keeps what is stored.
//
// A stored subscription that still bills — any plan-bearing status — keeps
// authority: a second live subscription is a DUPLICATE (a stale Checkout
// Session paid later, for example), never a replacement, however new it is.
// Plan changes go through the Portal on the SAME subscription and never reach
// this branch. Only an ended (terminal), missing or never-paid (`incomplete`)
// stored subscription can be replaced.
async function decideAuthority(storedId: string | null, incoming: Stripe.Subscription): Promise<Authority> {
  if (incoming.id === storedId)               return { apply: true }
  if (TERMINAL_STATUSES.has(incoming.status)) return { apply: false, reason: 'terminal' }
  if (!storedId)                              return { apply: true }
  if (!LIVE_STATUSES.has(incoming.status))    return { apply: false, reason: 'not-live' }

  const stored = await retrieveSubscriptionOrNull(storedId)
  if (!stored || TERMINAL_STATUSES.has(stored.status)) return { apply: true }
  if (PLAN_BEARING_STATUSES.has(stored.status))        return { apply: false, reason: 'duplicate' }
  if (incoming.created > stored.created)               return { apply: true }
  return { apply: false, reason: incoming.created === stored.created ? 'tie' : 'older' }
}

// The newest live subscription for a customer other than `excludeId`. Throws
// rather than guess when the answer cannot be determined safely.
async function findNewestLiveSubscription(customerId: string, excludeId: string): Promise<Stripe.Subscription | null> {
  // The default list status already excludes canceled subscriptions.
  const page = await stripe.subscriptions.list({ customer: customerId, limit: 100 }, LOCKED_READ)
  if (page.has_more) {
    throw new Error(`customer ${customerId} has too many subscriptions to choose a replacement safely`)
  }

  const live = page.data
    .filter(s => s.id !== excludeId && LIVE_STATUSES.has(s.status))
    .sort((a, b) => b.created - a.created)

  if (live.length === 0) return null
  if (live.length > 1 && live[0].created === live[1].created) {
    throw new Error(`customer ${customerId} has ambiguous newest live subscriptions (${live[0].id}, ${live[1].id})`)
  }
  return live[0]
}

// Payment grace for a subscription in `status`. The seven days start with
// whichever event first shows the failed payment — Stripe may deliver
// customer.subscription.updated (past_due) before or after
// invoice.payment_failed — and later events never move the deadline. A paid
// subscription clears it. Dates left beside a stored live status belong to an
// earlier, settled failure and are never reused.
function graceFor(
  status: string,
  stored: { stripeStatus: string | null; pastDueAt: Date | null; graceEndsAt: Date | null } | null,
): { pastDueAt?: Date | null; graceEndsAt?: Date | null } {
  if (LIVE_STATUSES.has(status)) return { pastDueAt: null, graceEndsAt: null }
  if (status !== 'past_due')     return {}

  const running = !!stored?.pastDueAt && !!stored.graceEndsAt && !LIVE_STATUSES.has(stored.stripeStatus ?? '')
  if (running) return {}

  const now = new Date()
  return { pastDueAt: now, graceEndsAt: new Date(now.getTime() + PAYMENT_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000) }
}

// The single write path for a subscription that has authority over an
// existing workspace row. Conditional on the stored id still being
// `previousId`: a concurrent change makes the write miss, and it throws so
// Stripe retries against fresh state.
//
// Usage resets only when a PAID entitlement starts: a new owning subscription
// that grants a paid plan, or the owning subscription's first payment turning
// its FREE (incomplete) record paid. Starting, abandoning or expiring an
// unpaid Checkout never resets usage; a duplicate event, a renewal or a
// Portal plan change on the same subscription never does either (renewals
// reset through invoice.paid's billing-period check, unchanged).
async function applySubscriptionState(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  sub: Stripe.Subscription,
  previousId: string | null,
): Promise<void> {
  const customerId       = sub.customer as string
  const priceId          = sub.items.data[0]?.price.id
  const plan             = planForSubscription(sub, priceId)
  const ownershipChanged = sub.id !== previousId
  const period           = getSubscriptionPeriod(sub, priceId)
  const stored           = await tx.subscription.findUnique({
    where:  { workspaceId },
    select: { plan: true, stripeStatus: true, pastDueAt: true, graceEndsAt: true },
  })
  const paidStarts       = plan !== 'FREE' && (ownershipChanged || stored?.plan === 'FREE')

  const result = await tx.subscription.updateMany({
    where: { workspaceId, stripeSubscriptionId: previousId },
    data: {
      plan,
      status:                   sub.status,
      stripeStatus:             sub.status,
      stripePriceId:            priceId,
      stripeSubscriptionId:     sub.id,
      stripeCustomerId:         customerId,
      stripeCurrentPeriodStart: period.start,
      stripeCurrentPeriodEnd:   period.end,
      currentPeriodEnd:         period.end,
      cancelAtPeriodEnd:        sub.cancel_at_period_end,
      ...graceFor(sub.status, ownershipChanged ? null : stored),
      ...(paidStarts ? { qbrCount: 0, exportCount: 0, periodStart: period.start } : {}),
    },
  })
  assertWritten(result.count, workspaceId, previousId)
}

function assertWritten(count: number, workspaceId: string, expectedId: string | null): void {
  if (count === 0) {
    throw new Error(
      `stale write for workspace ${workspaceId}: stored subscription is no longer ${expectedId ?? 'none'}; retrying against fresh state`
    )
  }
}

function logIgnored(eventType: string, subscriptionId: string, storedId: string | null, reason: string): void {
  console.warn(`[webhook] ${eventType}: ignoring ${subscriptionId} (${reason}); workspace owns ${storedId ?? 'none'}`)
}

export async function POST(req: NextRequest) {
  const body = await req.text()
  const sig  = req.headers.get('stripe-signature')

  if (!sig) {
    console.error('[webhook] Missing stripe-signature header')
    return NextResponse.json({ error: 'Missing signature' }, { status: 400 })
  }

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(body, sig, process.env.STRIPE_WEBHOOK_SECRET!)
  } catch (err: any) {
    console.error('[webhook] Signature verification failed:', err.message)
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  const { id: stripeEventId, type: eventType } = event

  const result = await claimEvent(stripeEventId, eventType)
  if (result.kind === 'done') return NextResponse.json({ received: true, idempotent: true })
  // Not a 2xx: if the run holding the claim dies, Stripe has to deliver again.
  if (result.kind === 'busy') return NextResponse.json({ error: 'Event is being processed' }, { status: 503 })
  const { claim } = result

  try {
    await handleEvent(event, claim)
    await completeClaim(claim)
    return NextResponse.json({ received: true })
  } catch (err: any) {
    const safeMessage = typeof err.message === 'string' ? err.message.slice(0, 500) : 'Unknown error'
    console.error(`[webhook] Handler failed for ${eventType} (${stripeEventId}):`, safeMessage)
    // A lost claim belongs to the delivery that took it over.
    if (!(err instanceof ClaimLostError)) await failClaim(claim, safeMessage)
    return NextResponse.json({ error: 'Handler failed' }, { status: 500 })
  }
}

async function handleEvent(event: Stripe.Event, claim: EventClaim): Promise<void> {
  switch (event.type) {
    case 'checkout.session.completed':
      await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session, claim)
      break
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
      await handleSubscriptionUpdated(event.data.object as Stripe.Subscription, event.type, claim)
      break
    case 'customer.subscription.deleted':
      await handleSubscriptionDeleted(event.data.object as Stripe.Subscription, claim)
      break
    case 'invoice.paid':
      await handleInvoicePaid(event.data.object as Stripe.Invoice, claim)
      break
    case 'invoice.payment_failed':
      await handleInvoicePaymentFailed(event.data.object as Stripe.Invoice, claim)
      break
    default:
      console.log(`[webhook] Unhandled event type: ${event.type}`)
  }
}

async function handleCheckoutCompleted(session: Stripe.Checkout.Session, claim: EventClaim): Promise<void> {
  const customerId     = session.customer as string
  const subscriptionId = session.subscription as string

  if (!subscriptionId) {
    console.warn('[webhook] checkout.session.completed: no subscriptionId')
    return
  }

  const workspaceId = session.metadata?.workspaceId ?? await resolveWorkspaceId(customerId)

  if (!workspaceId) {
    throw new Error(`checkout.session.completed: unable to resolve workspace for customer ${customerId}`)
  }

  const outcome = await withClaimedWorkspace(claim, workspaceId, tx =>
    recordCheckout(tx, workspaceId, customerId, subscriptionId))
  if (outcome.kind === 'none') return

  // The workspace is subscribed: no other session of it may stay payable.
  // Expiry first: reporting throws (event retried) if the alert can't be sent.
  await expireOtherOpenCheckoutSessions(customerId, workspaceId, session.id)
  if (outcome.kind === 'duplicate') {
    await reportDuplicateSubscription(workspaceId, outcome.storedId, outcome.sub, 'checkout.session.completed')
  }
}

type CheckoutOutcome =
  | { kind: 'none' }
  | { kind: 'activated' }
  | { kind: 'duplicate'; storedId: string; sub: Stripe.Subscription }

async function recordCheckout(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  customerId: string,
  subscriptionId: string,
): Promise<CheckoutOutcome> {
  const sub = await stripe.subscriptions.retrieve(subscriptionId, LOCKED_READ)

  // Existing row: a delayed checkout for an older (or now-ended) subscription
  // must not replace a newer one, and a retried checkout for the current
  // subscription must not reset usage — applySubscriptionState handles both.
  const { exists, storedId } = await loadStored(tx, workspaceId)
  if (exists) {
    const authority = await decideAuthority(storedId, sub)
    if (!authority.apply) {
      logIgnored('checkout.session.completed', sub.id, storedId, authority.reason)
      return authority.reason === 'duplicate' && storedId ? { kind: 'duplicate', storedId, sub } : { kind: 'none' }
    }
    // decideAuthority approves a terminal subscription only when it IS the
    // stored one: it has ended, so it takes the deletion path.
    if (TERMINAL_STATUSES.has(sub.status) && storedId === sub.id) {
      await endSubscription(tx, workspaceId, sub)
      return { kind: 'none' }
    }
    await applySubscriptionState(tx, workspaceId, sub, storedId)
    return { kind: 'activated' }
  }

  // No row yet and the subscription already ended: nothing to record.
  if (TERMINAL_STATUSES.has(sub.status)) {
    logIgnored('checkout.session.completed', sub.id, null, 'terminal')
    return { kind: 'none' }
  }

  // No row yet: first subscription for this workspace. create (not upsert) so
  // a concurrent first write fails and is retried instead of overwritten.
  const priceId = sub.items.data[0]?.price.id
  const plan    = planForSubscription(sub, priceId)
  const period  = getSubscriptionPeriod(sub, priceId)

  const subscriptionData = {
    stripeCustomerId:         customerId,
    stripeSubscriptionId:     subscriptionId,
    stripePriceId:            priceId,
    plan,
    status:                   sub.status,
    stripeStatus:             sub.status,
    stripeCurrentPeriodStart: period.start,
    stripeCurrentPeriodEnd:   period.end,
    currentPeriodEnd:         period.end,
    periodStart:              period.start,
    cancelAtPeriodEnd:        sub.cancel_at_period_end,
    qbrCount:    0,
    exportCount: 0,
    pastDueAt:   null,
    graceEndsAt: null,
  }

  await tx.subscription.create({
    data: { workspaceId, ...subscriptionData, exportedQbrIds: '[]' },
  })
  return { kind: 'activated' }
}

async function handleSubscriptionUpdated(
  eventSub: Stripe.Subscription,
  eventType: string,
  claim: EventClaim,
): Promise<void> {
  const customerId = eventSub.customer as string

  const workspaceId = await resolveWorkspaceId(customerId)
  if (!workspaceId) {
    throw new Error(`customer.subscription.updated: unable to resolve workspace for customer ${customerId}`)
  }

  const duplicate = await withClaimedWorkspace(claim, workspaceId, async (tx) => {
    // The payload may be stale or out of order; Stripe's current state wins.
    const sub = await stripe.subscriptions.retrieve(eventSub.id, LOCKED_READ)
    assertSubscriptionCustomer(sub, customerId, eventType)

    const { storedId } = await loadStored(tx, workspaceId)
    const authority = await decideAuthority(storedId, sub)
    if (!authority.apply) {
      logIgnored(eventType, sub.id, storedId, authority.reason)
      return authority.reason === 'duplicate' && storedId ? { storedId, sub } : null
    }

    // decideAuthority approves a terminal subscription only when it IS the
    // stored one, so a delayed terminal event for an older subscription never
    // gets here. incomplete_expired never produces a deleted event, so this is
    // where an unpaid first subscription ends — through the deletion path.
    if (TERMINAL_STATUSES.has(sub.status) && storedId === sub.id) {
      await endSubscription(tx, workspaceId, sub)
      return null
    }

    await applySubscriptionState(tx, workspaceId, sub, storedId)
    return null
  })

  if (duplicate) await reportDuplicateSubscription(workspaceId, duplicate.storedId, duplicate.sub, eventType)
}

// The only path that ends a subscription: customer.subscription.deleted, and
// a terminal status (canceled, incomplete_expired) reported for the CURRENT
// subscription by customer.subscription.updated or checkout.session.completed.
async function handleSubscriptionDeleted(sub: Stripe.Subscription, claim: EventClaim): Promise<void> {
  const customerId = sub.customer as string

  const workspaceId = await resolveWorkspaceId(customerId)
  if (!workspaceId) {
    throw new Error(`customer.subscription.deleted: unable to resolve workspace for customer ${customerId}`)
  }

  await withClaimedWorkspace(claim, workspaceId, tx => endSubscription(tx, workspaceId, sub))
}

async function endSubscription(tx: Prisma.TransactionClient, workspaceId: string, sub: Stripe.Subscription): Promise<void> {
  const customerId = sub.customer as string

  // Only the workspace's current subscription may end it. A stale or retried
  // delete for a replaced subscription is acknowledged as a no-op.
  const { storedId } = await loadStored(tx, workspaceId)
  if (storedId !== sub.id) {
    logIgnored('customer.subscription.deleted', sub.id, storedId, 'not current')
    return
  }

  // A newer live subscription whose own webhook has not been processed yet is
  // adopted directly, so the workspace never passes through FREE. Ambiguity
  // throws inside findNewestLiveSubscription (event FAILED, nothing written).
  const replacement = await findNewestLiveSubscription(customerId, sub.id)
  if (replacement) {
    await applySubscriptionState(tx, workspaceId, replacement, storedId)
    return
  }

  // Recorded as Stripe reports it; a deleted subscription is `canceled`.
  const terminalStatus = sub.status === 'incomplete_expired' ? 'incomplete_expired' : 'canceled'

  // stripePriceId is deliberately NOT cleared: the last recognized Price is
  // kept as billing history so the Customer Portal can still route a former
  // subscriber to their currency's configuration (lib/billing/portal-config.ts).
  // It is NOT evidence of an active subscription or entitlement — plan, status
  // and stripeSubscriptionId are, and they are reset here.
  const result = await tx.subscription.updateMany({
    where: { workspaceId, stripeSubscriptionId: sub.id },
    data: {
      plan:                 'FREE',
      status:               terminalStatus,
      stripeStatus:         terminalStatus,
      stripeSubscriptionId: null,
      cancelAtPeriodEnd:    false,
      pastDueAt:            null,
      graceEndsAt:          null,
    },
  })
  assertWritten(result.count, workspaceId, sub.id)
}

// ─── Invoice → subscription ─────────────────────────────────────────────────
// The subscription comes from the invoice payload via
// resolveInvoiceSubscription (newer `parent.subscription_details` shape and
// legacy `subscription`). An unresolvable subscription invoice throws (event
// FAILED, Stripe retries); only an invoice Stripe marks as unrelated to any
// subscription is acknowledged without effect.

function stripeIdOf(ref: string | { id: string } | null | undefined): string | null {
  if (!ref) return null
  return typeof ref === 'string' ? ref : ref.id
}

function resolveInvoiceTarget(invoice: Stripe.Invoice, eventType: string): { customerId: string; subscriptionId: string } | null {
  const link = resolveInvoiceSubscription(invoice)
  if (link.kind === 'none') {
    console.log(`[webhook] ${eventType}: invoice ${invoice.id} is not subscription-generated; no billing state change`)
    return null
  }

  const customerId = stripeIdOf(invoice.customer)
  if (!customerId) throw new Error(`${eventType}: invoice ${invoice.id} has no customer`)

  return { customerId, subscriptionId: link.subscriptionId }
}

// The retrieved subscription must belong to the invoice's customer; anything
// else is drift that must not be written.
function assertSubscriptionCustomer(sub: Stripe.Subscription, customerId: string, eventType: string): void {
  if (stripeIdOf(sub.customer) !== customerId) {
    throw new Error(`${eventType}: subscription ${sub.id} does not belong to invoice customer ${customerId}`)
  }
}

async function handleInvoicePaid(invoice: Stripe.Invoice, claim: EventClaim): Promise<void> {
  const target = resolveInvoiceTarget(invoice, 'invoice.paid')
  if (!target) return
  const { customerId, subscriptionId } = target

  const workspaceId = await resolveWorkspaceId(customerId)
  if (!workspaceId) {
    throw new Error(`invoice.paid: unable to resolve workspace for customer ${customerId}`)
  }

  await withClaimedWorkspace(claim, workspaceId, async (tx) => {
    const existing = await tx.subscription.findUnique({
      where:  { workspaceId },
      select: { plan: true, periodStart: true, stripeSubscriptionId: true, stripeStatus: true, pastDueAt: true, graceEndsAt: true },
    })

    // Invoices never make a subscription current; one for an obsolete
    // subscription must not touch status, period or usage.
    if (!existing || existing.stripeSubscriptionId !== subscriptionId) {
      logIgnored('invoice.paid', subscriptionId, existing?.stripeSubscriptionId ?? null, 'not current')
      return
    }

    const sub    = await stripe.subscriptions.retrieve(subscriptionId, LOCKED_READ)
    assertSubscriptionCustomer(sub, customerId, 'invoice.paid')
    const period = getSubscriptionPeriod(sub, sub.items.data[0]?.price.id)

    // Compared with periodStart (when the usage counters last started), never
    // with stripeCurrentPeriodStart: at a renewal Stripe sends
    // customer.subscription.updated about an hour before invoice.paid, so the
    // stored Stripe period is already the new one and the reset would be missed.
    // A same-period invoice (Portal upgrade, retry) never resets. A first
    // payment (stored plan still FREE) is reset by applySubscriptionState.
    const newPeriodStart = period.start
    const periodChanged  = existing.plan !== 'FREE' && newPeriodStart.getTime() > existing.periodStart.getTime()

    const result = await tx.subscription.updateMany({
      where: { workspaceId, stripeSubscriptionId: subscriptionId },
      data: {
        stripeCustomerId:         customerId,
        status:                   sub.status,
        stripeStatus:             sub.status,
        stripeCurrentPeriodStart: newPeriodStart,
        stripeCurrentPeriodEnd:   period.end,
        currentPeriodEnd:         period.end,
        cancelAtPeriodEnd:        sub.cancel_at_period_end,
        // Paying one invoice while another is still overdue keeps the deadline.
        ...graceFor(sub.status, existing),
        ...(periodChanged ? {
          qbrCount:       0,
          exportCount:    0,
          exportedQbrIds: '[]',
          periodStart:    newPeriodStart,
        } : {}),
      },
    })
    assertWritten(result.count, workspaceId, subscriptionId)
  })
}

async function handleInvoicePaymentFailed(invoice: Stripe.Invoice, claim: EventClaim): Promise<void> {
  const target = resolveInvoiceTarget(invoice, 'invoice.payment_failed')
  if (!target) return
  const { customerId, subscriptionId } = target

  const workspaceId = await resolveWorkspaceId(customerId)
  if (!workspaceId) {
    throw new Error(`invoice.payment_failed: unable to resolve workspace for customer ${customerId}`)
  }

  const notice = await withClaimedWorkspace(claim, workspaceId, async (tx) => {
    const existing = await tx.subscription.findUnique({
      where:  { workspaceId },
      select: { stripeSubscriptionId: true, stripeStatus: true, pastDueAt: true, graceEndsAt: true },
    })

    // An obsolete subscription's failed invoice must not change status, start a
    // grace period, or email the owner.
    if (!existing || existing.stripeSubscriptionId !== subscriptionId) {
      logIgnored('invoice.payment_failed', subscriptionId, existing?.stripeSubscriptionId ?? null, 'not current')
      return null
    }

    const sub = await stripe.subscriptions.retrieve(subscriptionId, LOCKED_READ)
    assertSubscriptionCustomer(sub, customerId, 'invoice.payment_failed')

    // Only an overdue subscription gets a warning. If it is live again, the
    // customer has paid since this event was sent. A never-paid (incomplete)
    // or ended one has no paid access to warn about.
    if (sub.status !== 'past_due' && sub.status !== 'unpaid') {
      logIgnored('invoice.payment_failed', subscriptionId, existing.stripeSubscriptionId, `subscription is ${sub.status}`)
      return null
    }

    const grace = graceFor(sub.status, existing)
    const result = await tx.subscription.updateMany({
      where: { workspaceId, stripeSubscriptionId: subscriptionId },
      data: { status: sub.status, stripeStatus: sub.status, ...grace },
    })
    assertWritten(result.count, workspaceId, subscriptionId)
    return { graceEndsAt: grace.graceEndsAt ?? existing.graceEndsAt }
  })

  if (!notice) return
  await sendPaymentFailedEmail(workspaceId, claim.stripeEventId, notice).catch(err => {
    console.error(`[webhook] Payment failed email NOT sent for workspace ${workspaceId} (${claim.stripeEventId}): ${err?.message}`)
  })
}

// Every failed attempt sends one email, always with the ORIGINAL deadline.
// Throws when it could not be sent; the caller logs it.
async function sendPaymentFailedEmail(
  workspaceId: string,
  stripeEventId: string,
  notice: { graceEndsAt: Date | null },
): Promise<void> {
  const workspace = await prisma.workspace.findUnique({
    where:   { id: workspaceId },
    include: { members: { where: { role: 'OWNER' }, include: { user: true }, take: 1 } },
  })

  const ownerEmail = workspace?.members[0]?.user?.email
  if (!ownerEmail) {
    console.warn('[webhook] No owner email found for workspace', workspaceId)
    return
  }

  const { Resend } = await import('resend')
  const resend = new Resend(process.env.RESEND_API_KEY)

  const inGrace = !!notice.graceEndsAt && new Date() < notice.graceEndsAt
  const access  = inGrace
    ? `Your plan stays active until <strong>${formatGraceDeadline(notice.graceEndsAt!)}</strong>. Please update your payment details before then.`
    : 'There is no grace period left for this payment, so your workspace now has Free plan limits. Your clients and QBRs are kept. Update your payment details to restore your plan.'

  // Resend resolves with { error } for a rejected email and throws only on
  // network failures; both must be logged. The key makes Resend drop a repeat
  // if this event is processed again after a crash (kept for 24 hours).
  const { error } = await resend.emails.send({
    from:    'billing@misecuretechsolutions.com',
    to:      ownerEmail,
    subject: 'Action required: Payment failed for QBR Deck',
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
        <h2 style="color: #0C101C;">Payment failed</h2>
        <p style="color: #374151;">
          We were unable to process your payment for <strong>QBR Deck</strong>.
          ${access}
        </p>
        <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/billing"
           style="display:inline-block;margin-top:16px;padding:12px 24px;background:#0C101C;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">
          Update payment method
        </a>
        <p style="color: #9CA3AF; font-size: 12px; margin-top: 24px;">
          If you have questions, contact us at support@misecuretechsolutions.com
        </p>
      </div>
    `,
  }, { idempotencyKey: `payment-failed/${stripeEventId}/${inGrace ? 'grace' : 'ended'}` })
  if (error) throw new Error(error.message)
}
