import type Stripe from 'stripe'
import { stripe } from '@/lib/stripe'

// ─── Open subscription Checkout Sessions, per workspace ─────────────────────
// A Checkout Session stays payable until it expires, whatever happened to the
// workspace in between. Completing a stale one creates a second subscription,
// so a workspace keeps at most ONE payable session at a time:
//   - the checkout route reuses or expires a workspace's open sessions under
//     the workspace row lock before it creates a new one;
//   - the webhook expires the rest once a subscription is activated.
// Every operation is scoped by metadata.workspaceId, so another workspace's
// session is never touched even if it were on the same Stripe customer.

// Stripe's minimum lifetime is 30 minutes after creation, so a 30-second
// margin keeps a request from being rejected because of clock skew.
export const CHECKOUT_SESSION_TTL_SECONDS = 30 * 60 + 30

// A session closer than this to expiry is not handed out again.
export const MIN_REUSE_REMAINING_SECONDS = 10 * 60

export function checkoutSessionExpiresAt(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000) + CHECKOUT_SESSION_TTL_SECONDS
}

export async function listOpenWorkspaceCheckoutSessions(
  customerId: string,
  workspaceId: string,
): Promise<Stripe.Checkout.Session[]> {
  const page = await stripe.checkout.sessions.list({
    customer: customerId,
    status:   'open',
    limit:    100,
    expand:   ['data.line_items'],
  })
  if (page.has_more) {
    console.warn(`[checkout] customer ${customerId} has more than 100 open Checkout Sessions; only the first page is handled`)
  }
  return page.data.filter(s => s.mode === 'subscription' && s.metadata?.workspaceId === workspaceId)
}

export type ExpireOutcome = 'expired' | 'completed' | 'closed'

// `completed` means the customer paid this session before it could be
// expired: a subscription now exists (or is about to) for the workspace.
export async function expireCheckoutSession(sessionId: string): Promise<ExpireOutcome> {
  try {
    await stripe.checkout.sessions.expire(sessionId)
    return 'expired'
  } catch (err) {
    const current = await stripe.checkout.sessions.retrieve(sessionId)
    if (current.status === 'complete') return 'completed'
    if (current.status === 'expired')  return 'closed'
    throw err
  }
}

// Best effort, after a subscription is activated or a duplicate is detected:
// a failure is logged and never fails the webhook that called it.
export async function expireOtherOpenCheckoutSessions(
  customerId: string,
  workspaceId: string,
  keepSessionId: string | null,
): Promise<void> {
  try {
    const open = await listOpenWorkspaceCheckoutSessions(customerId, workspaceId)
    for (const session of open) {
      if (session.id === keepSessionId) continue
      const outcome = await expireCheckoutSession(session.id)
      console.log(`[checkout] open session ${session.id} for workspace ${workspaceId}: ${outcome}`)
    }
  } catch (err: any) {
    console.error(`[checkout] could not expire open Checkout Sessions for workspace ${workspaceId}: ${err?.message}`)
  }
}

export function sessionPriceId(session: Stripe.Checkout.Session): string | null {
  return session.line_items?.data?.[0]?.price?.id ?? null
}
