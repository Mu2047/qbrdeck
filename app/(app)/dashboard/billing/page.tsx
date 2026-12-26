import { auth } from '@clerk/nextjs/server'
import { redirect } from 'next/navigation'
import { PLAN_LIMITS, PLAN_NAMES, formatLimit, shouldResetPeriod, type PlanKey } from '@/lib/limits'
import { formatPrice } from '@/lib/billing/format-price'
import { PAID_PLANS, formatRegionalPrice } from '@/lib/billing/regional-prices'
import { selectableRegions, resolvePageRegion, displayRegionForStoredPrice, regionSelectorLabel } from '@/lib/billing/checkout-region'
import { hasLivePaidSubscription } from '@/lib/billing/checkout-request'
import { getEffectivePlan } from '@/lib/subscription-access'
import { currencyForStripePrice } from '@/lib/billing/portal-config'
import type { BillingCurrency } from '@/lib/billing/currencies'
import { REGIONS } from '@/lib/billing/regions'
import { prisma } from '@/lib/prisma'
import { getWorkspaceContext } from '@/lib/workspace'
import { can } from '@/lib/permissions'
import { Check, Zap } from 'lucide-react'
import { BillingButton } from './billing-button'
import { PaymentWarning } from '../payment-warning'

export default async function BillingPage({
  searchParams,
}: {
  searchParams?: { region?: string | string[] }
}) {
  const { userId } = auth()
  if (!userId) redirect('/sign-in')

  const ctx = await getWorkspaceContext()
  if (!ctx) redirect('/sign-in')

  const sub         = ctx.subscription

  // Same Owner-only check the checkout and portal routes enforce, on the role
  // in the ACTIVE workspace. Everyone sees plan and usage; only an Owner gets
  // the controls that start a checkout or open the Stripe portal.
  const canManageBilling = can.manageBilling(ctx.member.role)

  // ── Live usage counters ───────────────────────────────────────────────────
  const workspaceId  = ctx.workspaceId
  const clientCount  = await prisma.client.count({ where: { workspaceId } })
  const memberCount  = await prisma.workspaceMember.count({ where: { workspaceId } })

  // Seats are reserved by active members AND still-valid pending invitations —
  // the same definition the invite route enforces. Counting members alone
  // would show "3 / 5" while two pending invitations already hold the rest.
  const pendingInviteCount = await prisma.workspaceInvite.count({
    where: { workspaceId, status: 'PENDING', expiresAt: { gt: new Date() } },
  })
  const seatsUsed = memberCount + pendingInviteCount

  // Region comes from server config only: selectableRegions() is ['GLOBAL']
  // unless a region is enabled by BILLING_PREVIEW_REGIONS (Preview) or
  // BILLING_PRODUCTION_REGIONS (Production; narrowed to the listed workspaces
  // while BILLING_PRODUCTION_TEST_WORKSPACES is non-empty), so ?region= can
  // never select anything else. The checkout route re-validates the region for
  // the same workspace regardless. Amounts come from the canonical pricing config.
  const regions = selectableRegions(process.env, workspaceId)

  // Same live-subscription guard as the checkout route: a paid workspace
  // never sees the region selector (and its checkout would be refused 409).
  const guardSub = await prisma.subscription.findUnique({
    where:  { workspaceId },
    select: { plan: true, status: true, stripeStatus: true, stripeSubscriptionId: true },
  })
  const hasPaidSub         = hasLivePaidSubscription(guardSub)

  // The plan shown is the canonical EFFECTIVE plan (lib/subscription-access):
  // a stored plan whose subscription has ended or never got paid is shown as
  // FREE, not as a current paid plan.
  const accessSub = await prisma.subscription.findUnique({
    where:  { workspaceId },
    select: { plan: true, status: true, stripeStatus: true, pastDueAt: true, graceEndsAt: true, cancelAtPeriodEnd: true },
  })
  const currentPlan = (accessSub ? getEffectivePlan(accessSub) : 'FREE') as PlanKey
  const limits      = PLAN_LIMITS[currentPlan]

  // FREE counters read as 0 once a new calendar month starts (see
  // app/api/subscription/route.ts); paid ones reset at Stripe renewal.
  const freeResetDue = !!sub && currentPlan === 'FREE' && shouldResetPeriod(new Date(sub.periodStart))
  const qbrUsed      = freeResetDue ? 0 : (sub?.qbrCount    ?? 0)
  const exportUsed   = freeResetDue ? 0 : (sub?.exportCount ?? 0)
  const showRegionSelector = canManageBilling && regions.length > 1 && !hasLivePaidSubscription(guardSub)

  // Without the selector the page is always GLOBAL/USD, whatever ?region= says.
  const region            = showRegionSelector ? resolvePageRegion(searchParams?.region, process.env, workspaceId) : 'GLOBAL'
  const checkoutAvailable = regions.includes(region)
  const selectorLabel     = regionSelectorLabel()

  // Price-card display only. A paid workspace shows the currency of its stored
  // Stripe Price (unknown/missing → USD); ?region=, the checkout flags and the
  // certification allow-list never apply. Checkout region and availability
  // above are unchanged.
  const storedPrice   = hasPaidSub
    ? await prisma.subscription.findUnique({ where: { workspaceId }, select: { stripePriceId: true } })
    : null
  const displayRegion = hasPaidSub ? displayRegionForStoredPrice(storedPrice?.stripePriceId) : region

  // Only an Owner of a workspace WITHOUT a live paid subscription may start a
  // checkout. A paid workspace changes plan through Manage Subscription (the
  // checkout route would refuse it 409 SUBSCRIPTION_EXISTS anyway).
  const canStartCheckout = canManageBilling && !hasPaidSub

  // Informational only. Uses the same fail-closed lookup as the portal route:
  // a missing/unknown Price never becomes a guessed "USD" here.
  const billedCurrency = hasPaidSub ? subscriptionCurrency(storedPrice?.stripePriceId) : null

  return (
    <div className="p-8 max-w-5xl">
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-navy-800">Billing & Plan</h1>
        <p className="text-gray-500 text-sm mt-1">
          Current plan: <span className="font-medium text-navy-800">{PLAN_NAMES[currentPlan]}</span>
        </p>
      </div>

      <PaymentWarning subscription={accessSub} canManageBilling={canManageBilling} />

      {/* ── Usage card — shown for all plans ─────────────────────────────────── */}
      <div className={`card p-5 mb-8 ${currentPlan === 'FREE' ? 'bg-amber-50 border border-amber-200' : 'bg-gray-50 border border-gray-200'}`}>
        <div className="flex items-center gap-2 mb-4">
          <Zap size={15} className={currentPlan === 'FREE' ? 'text-amber-500' : 'text-navy-500'} />
          <p className={`text-sm font-medium ${currentPlan === 'FREE' ? 'text-amber-800' : 'text-navy-800'}`}>
            {currentPlan === 'FREE' ? 'Free plan usage this month' : `${PLAN_NAMES[currentPlan]} plan usage`}
          </p>
        </div>
        <div className="grid grid-cols-2 gap-x-8 gap-y-4">

          {/* Clients */}
          <UsageRow
            label="Clients"
            used={clientCount}
            limit={limits.clients}
            isFree={currentPlan === 'FREE'}
          />

          {/* QBRs */}
          <UsageRow
            label="QBRs generated this month"
            used={qbrUsed}
            limit={limits.qbrsPerMonth}
            isFree={currentPlan === 'FREE'}
          />

          {/* Export packages */}
          <UsageRow
            label="Export packages this month"
            used={exportUsed}
            limit={limits.exportPackagesPerMonth}
            isFree={currentPlan === 'FREE'}
          />

          {/* Team seats — members + valid pending invitations */}
          <UsageRow
            label={pendingInviteCount > 0 ? 'Team seats (incl. pending invites)' : 'Team members'}
            used={seatsUsed}
            limit={limits.teamSeats}
            isFree={currentPlan === 'FREE'}
          />
        </div>
      </div>

      {/* ── Billing region selector (only when a regional checkout is enabled) ── */}
      {showRegionSelector && (
        <div className="mb-4 flex items-center gap-2 text-sm" aria-label={selectorLabel}>
          <span className="text-gray-500">{selectorLabel}:</span>
          {regions.map(code => (
            <a
              key={code}
              href={`/dashboard/billing?region=${code}`}
              aria-current={code === region ? 'true' : undefined}
              className={code === region ? 'btn-primary text-xs py-1 px-3' : 'btn-secondary text-xs py-1 px-3'}
            >
              {REGIONS[code].currency} — {REGIONS[code].label}
            </a>
          ))}
        </div>
      )}

      {/* ── Plan cards ────────────────────────────────────────────────────────── */}
      {/* Two columns until xl: beside the fixed 240px sidebar a 4-column row at
          md/lg leaves ~56–120px per card, too narrow for any price. */}
      <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-4">

        {/* Free */}
        <div className={`card p-6 flex flex-col ${currentPlan === 'FREE' ? 'ring-2 ring-navy-800' : ''}`}>
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-bold text-navy-800 text-lg">Free</h2>
            {currentPlan === 'FREE' && <span className="badge-gray">Current</span>}
          </div>
          <MonthlyPrice price={formatPrice(0, 'USD')} />
          <ul className="space-y-2 mb-6 flex-1">
            {buildFeatureList('FREE').map(f => (
              <li key={f} className="flex items-center gap-2 text-sm text-gray-600">
                <Check size={14} className="text-green-500 flex-shrink-0" />{f}
              </li>
            ))}
          </ul>
          <button disabled className="btn-secondary text-sm py-2 w-full opacity-50 cursor-not-allowed">
            {currentPlan === 'FREE' ? 'Current plan' : 'Free'}
          </button>
        </div>

        {PAID_PLANS.map(planKey => {
          const isCurrent = currentPlan === planKey
          return (
            <div key={planKey} className={`card p-6 flex flex-col relative ${isCurrent ? 'ring-2 ring-navy-800' : planKey === 'GROWTH' ? 'ring-2 ring-gold-500' : ''}`}>
              {planKey === 'GROWTH' && !isCurrent && (
                <div className="absolute -top-3 left-1/2 -translate-x-1/2">
                  <span className="bg-gold-500 text-white text-xs font-bold px-3 py-1 rounded-full">Most Popular</span>
                </div>
              )}
              <div className="flex items-center justify-between mb-4">
                <h2 className="font-bold text-navy-800 text-lg">{PLAN_NAMES[planKey]}</h2>
                {isCurrent && <span className="badge-gray">Current</span>}
              </div>
              <MonthlyPrice price={formatRegionalPrice(planKey, displayRegion)} />
              <ul className="space-y-2 mb-6 flex-1">
                {buildFeatureList(planKey).map(f => (
                  <li key={f} className="flex items-center gap-2 text-sm text-gray-600">
                    <Check size={14} className="text-green-500 flex-shrink-0" />{f}
                  </li>
                ))}
              </ul>
              {canStartCheckout ? (
                <BillingButton planKey={planKey} isCurrent={isCurrent} checkoutAvailable={checkoutAvailable} region={region} />
              ) : isCurrent ? (
                <button disabled className="btn-secondary w-full justify-center opacity-50 cursor-not-allowed">
                  Current plan
                </button>
              ) : null}
            </div>
          )
        })}
      </div>

      {!canManageBilling && (
        <p className="text-gray-500 text-sm mt-6">
          Only the workspace Owner can change the plan or manage the subscription.
        </p>
      )}

      {/* ── Manage subscription ───────────────────────────────────────────────── */}
      {canManageBilling && sub?.stripeSubscriptionId && (
        <div className="mt-8 p-4 card flex items-center justify-between">
          <div>
            <p className="text-sm font-medium text-navy-800">Manage subscription</p>
            <p className="text-xs text-gray-400 mt-0.5">Cancel, update payment method, or view invoices</p>
            {hasPaidSub && (
              <p className="text-xs text-gray-500 mt-1">
                {billedCurrency
                  ? `Your subscription is billed in ${billedCurrency}. Manage plan changes through Manage Subscription.`
                  : 'Manage plan changes through Manage Subscription.'}
              </p>
            )}
          </div>
          <BillingButton planKey="MANAGE" isCurrent={false} />
        </div>
      )}

      <p className="text-gray-400 text-xs mt-4">
        Cancel anytime. Upgrades take effect immediately and are prorated for the rest of your
        billing period, with credit for unused time on your previous plan. Downgrades and
        cancellations take effect at the end of your current billing period. Other payments are
        generally non-refundable, except where required by law. See our{' '}
        <a href="/terms" className="underline hover:text-gray-600">Terms of Service</a>.
      </p>
    </div>
  )
}

// ── Subscription currency (display) ───────────────────────────────────────────
// currencyForStripePrice fails closed on a missing/unknown Price or bad config;
// the page then names no currency rather than guessing one.

function subscriptionCurrency(priceId: string | null | undefined): BillingCurrency | null {
  try {
    return currencyForStripePrice(priceId)
  } catch {
    return null
  }
}

// ── Plan card price ───────────────────────────────────────────────────────────
// Display only: receives the already-formatted canonical price string.
// flex-wrap lets /month drop below the price on a narrow card. Intl prices hold
// only non-breaking spaces (XOF "55 000 F CFA"), so the old inline spans had no
// break point and overflowed. A long price (only XOF; "D 7,500" is 7 chars) is
// a size smaller except in the roomy 2-column lg row; "$49"/"D 2,000" keep
// text-3xl everywhere.

function MonthlyPrice({ price }: { price: string }) {
  const size = price.length > 8 ? 'text-2xl lg:text-3xl xl:text-2xl' : 'text-3xl'
  return (
    <div className="mb-5 flex flex-wrap items-baseline">
      <span className={`${size} font-bold text-navy-800 whitespace-nowrap`}>{price}</span>
      <span className="text-gray-400 text-sm">/month</span>
    </div>
  )
}

// ── Usage row component ───────────────────────────────────────────────────────

function UsageRow({ label, used, limit, isFree }: {
  label:  string
  used:   number
  limit:  number | null
  isFree: boolean
}) {
  const isUnlimited = limit === null
  const pct         = isUnlimited ? 0 : Math.min((used / limit!) * 100, 100)
  const isNearLimit = !isUnlimited && pct >= 80

  return (
    <div>
      <div className="flex justify-between text-xs mb-1">
        <span className={isFree ? 'text-gray-600' : 'text-gray-500'}>{label}</span>
        <span className={isFree ? 'text-gray-700 font-medium' : 'text-gray-500'}>
          {used} / {isUnlimited ? 'Unlimited' : limit}
        </span>
      </div>
      {!isUnlimited ? (
        <div className={`h-1.5 rounded-full ${isFree ? 'bg-amber-200' : 'bg-gray-200'}`}>
          <div
            className={`h-1.5 rounded-full transition-all ${isNearLimit ? 'bg-red-500' : isFree ? 'bg-amber-500' : 'bg-navy-500'}`}
            style={{ width: `${pct}%` }}
          />
        </div>
      ) : (
        <div className="h-1.5 rounded-full bg-green-100">
          <div className="h-1.5 w-full rounded-full bg-green-400 opacity-40" />
        </div>
      )}
    </div>
  )
}

// ── Feature list builder — reads from PLAN_LIMITS ─────────────────────────────
// Builds the feature bullet list from structured limits, not hardcoded strings.
// This ensures billing page always matches actual enforcement.

function buildFeatureList(plan: keyof typeof PLAN_LIMITS): string[] {
  const l = PLAN_LIMITS[plan]
  const features: string[] = []

  // Clients
  features.push(l.clients === null ? 'Unlimited clients' : `${l.clients} client${l.clients !== 1 ? 's' : ''}`)

  // QBRs
  features.push(l.qbrsPerMonth === null ? 'Unlimited QBRs' : `${l.qbrsPerMonth} QBRs per month`)

  // Exports
  if (l.exportPackagesPerMonth === null) {
    features.push('Unlimited exports')
  } else {
    features.push(`${l.exportPackagesPerMonth} export${l.exportPackagesPerMonth !== 1 ? 's' : ''} per month`)
  }

  // Export format
  if (plan !== 'FREE') features.push('PDF + PowerPoint export')
  if (plan === 'FREE')  features.push('Browser preview')

  // White-label
  if (l.whiteLabel) {
    features.push('White-label branding')
  } else {
    features.push('QBR Deck platform branding')
  }

  // Analytics
  if (l.analytics === 'full') features.push('Advanced analytics')

  // Team seats
  if (l.teamSeats === null) {
    features.push('Unlimited team members')
  } else if (l.teamSeats === 1) {
    features.push('Single user')
  } else {
    features.push(`Up to ${l.teamSeats} team members`)
  }

  // Priority support
  if (plan === 'GROWTH' || plan === 'AGENCY') features.push('Priority support')

  return features
}
