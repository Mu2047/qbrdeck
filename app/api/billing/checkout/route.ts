import { auth } from '@clerk/nextjs/server'
import { NextRequest, NextResponse } from 'next/server'
import { stripe, createOrRetrieveCustomer } from '@/lib/stripe'
import { prisma } from '@/lib/prisma'
import { getWorkspaceMembership } from '@/lib/workspace'
import { can } from '@/lib/permissions'
import {
  parseCheckoutRequest,
  hasLivePaidSubscription,
  EXISTING_SUBSCRIPTION_MESSAGE,
} from '@/lib/billing/checkout-request'
import { resolveAppOrigin } from '@/lib/app-origin'
import { lockWorkspaceRow } from '@/lib/workspace-lock'
import {
  checkoutSessionExpiresAt,
  expireCheckoutSession,
  listOpenWorkspaceCheckoutSessions,
  sessionPriceId,
  MIN_REUSE_REMAINING_SECONDS,
} from '@/lib/billing/checkout-sessions'
import type { RegionalPrice } from '@/lib/billing/regional-prices'

export async function POST(req: NextRequest) {
  try {
    const { userId: clerkId } = auth()
    if (!clerkId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const membership = await getWorkspaceMembership(clerkId)
    if (!membership) return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })

    if (!can.manageBilling(membership.role))
      return NextResponse.json({ error: 'Only the workspace owner can manage billing' }, { status: 403 })

    const user = await prisma.user.findUnique({ where: { clerkId } })
    if (!user) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const body = await req.json().catch(() => null)

    // Server-controlled price only: the body names a plan/region/currency (or,
    // for the transition release, an exact configured USD priceId) and the
    // Stripe Price is resolved from server config — see lib/billing/checkout-request.ts.
    // The workspace ID (for the Production certification allow-list) is the
    // session's active workspace, never anything the client sent.
    const parsed = parseCheckoutRequest(body, process.env, membership.workspaceId)
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status })
    const { price } = parsed

    // A live subscription must never get a second, parallel one through
    // Checkout. Checked before any Stripe call.
    const existing = await prisma.subscription.findUnique({
      where:  { workspaceId: membership.workspaceId },
      select: { plan: true, status: true, stripeStatus: true, stripeSubscriptionId: true },
    })
    if (hasLivePaidSubscription(existing))
      return NextResponse.json({ error: EXISTING_SUBSCRIPTION_MESSAGE, code: 'SUBSCRIPTION_EXISTS' }, { status: 409 })

    // Regional (non-USD) prices are certified against Stripe before anything
    // is created: env config only proves a Price ID is unique, not that it is
    // the right currency, amount or interval. The USD path is unchanged.
    if (price.region !== 'GLOBAL' && !(await isCertifiedRegionalPrice(price))) {
      console.error(`[checkout] Regional Stripe Price failed certification for ${price.plan}/${price.region}`)
      return NextResponse.json({ error: 'Billing is temporarily unavailable' }, { status: 500 })
    }

    const workspaceId = membership.workspaceId

    // Return to the exact trusted origin checkout started from (see lib/app-origin.ts).
    const appOrigin  = resolveAppOrigin(req)
    const successUrl = `${appOrigin}/dashboard/billing?success=true`
    const cancelUrl  = `${appOrigin}/dashboard/billing`

    // The workspace row lock below must not be held while the customer lookup
    // INSERTS this workspace's Subscription row (the row's foreign key would
    // wait on that very lock), so a missing row is created first, committed,
    // as the usual FREE placeholder. ON CONFLICT DO NOTHING: concurrent
    // requests and existing rows are unaffected.
    await prisma.subscription.createMany({
      data: [{ workspaceId, stripeCustomerId: `free_${workspaceId}`, plan: 'FREE' }],
      skipDuplicates: true,
    })

    // One payable Checkout Session per workspace at a time. Requests for the
    // same workspace (other tabs, double clicks) run one after another under
    // the Workspace row lock, re-check the guard, and reuse or expire every
    // open session of this workspace before a new one is created.
    const outcome = await prisma.$transaction(async (tx) => {
      await lockWorkspaceRow(tx, workspaceId)

      const current = await tx.subscription.findUnique({
        where:  { workspaceId },
        select: { plan: true, status: true, stripeStatus: true, stripeSubscriptionId: true },
      })
      if (hasLivePaidSubscription(current)) return { kind: 'exists' as const }

      const customerId = await createOrRetrieveCustomer({
        workspaceId,
        email: user.email,
        name: user.name ?? undefined,
      })

      // Stripe is the source of truth while a webhook is still on its way: a
      // paid (or pending) subscription not yet recorded locally blocks too.
      // The customer belongs to this workspace only (lib/stripe.ts).
      const subs = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 })
      if (subs.data.some(s => !TERMINAL_STRIPE_STATUSES.has(s.status))) return { kind: 'exists' as const }

      const nowSec = Math.floor(Date.now() / 1000)
      let reusable: string | null = null
      for (const open of await listOpenWorkspaceCheckoutSessions(customerId, workspaceId)) {
        const sameCheckout = !reusable
          && sessionPriceId(open) === price.stripePriceId
          && open.success_url === successUrl
          && !!open.url
          && open.expires_at - nowSec >= MIN_REUSE_REMAINING_SECONDS
        if (sameCheckout) { reusable = open.url; continue }
        // Superseded (other plan/currency/origin, nearly expired, or extra).
        if (await expireCheckoutSession(open.id) === 'completed') return { kind: 'exists' as const }
      }
      if (reusable) return { kind: 'url' as const, url: reusable }

      const session = await stripe.checkout.sessions.create({
        customer: customerId,
        payment_method_types: ['card'],
        line_items: [{ price: price.stripePriceId, quantity: 1 }],
        mode: 'subscription',
        success_url: successUrl,
        cancel_url:  cancelUrl,
        expires_at:  checkoutSessionExpiresAt(),
        allow_promotion_codes: true,
        // plan/region/currency are an audit trail only — the webhook derives the
        // plan from the subscription's Stripe Price, never from metadata.
        // workspaceId also scopes session reuse and expiry to this workspace.
        metadata: {
          workspaceId,
          plan:        price.plan,
          region:      price.region,
          currency:    price.currency,
        },
      })
      return { kind: 'url' as const, url: session.url }
    }, { maxWait: 10_000, timeout: 30_000 })

    if (outcome.kind === 'exists')
      return NextResponse.json({ error: EXISTING_SUBSCRIPTION_MESSAGE, code: 'SUBSCRIPTION_EXISTS' }, { status: 409 })
    return NextResponse.json({ url: outcome.url })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

const TERMINAL_STRIPE_STATUSES = new Set(['canceled', 'incomplete_expired'])

// The configured Stripe Price must be exactly the approved one: active, in
// the region's currency, at the approved amount, billed monthly. Any lookup
// error or mismatch fails closed.
async function isCertifiedRegionalPrice(price: RegionalPrice & { stripePriceId: string }): Promise<boolean> {
  try {
    const stripePrice = await stripe.prices.retrieve(price.stripePriceId)
    return stripePrice.active === true
      && stripePrice.currency === price.currency.toLowerCase()
      && stripePrice.unit_amount === price.unitAmountMinor
      && stripePrice.type === 'recurring'
      && stripePrice.recurring?.interval === 'month'
      && (stripePrice.recurring?.interval_count ?? 1) === 1
  } catch {
    return false
  }
}
