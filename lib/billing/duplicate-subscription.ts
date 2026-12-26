import { createHash } from 'crypto'
import type Stripe from 'stripe'
import { stripe } from '@/lib/stripe'

// ─── Duplicate subscription detection and operator notification ─────────────
// A workspace whose stored subscription is still live must never be moved to
// a second live subscription (see decideAuthority in the Stripe webhook). When
// one appears anyway — a stale Checkout Session completed, a session created
// outside the app — it is reported here so an operator can cancel and refund
// it (docs/runbooks/duplicate-subscription-recovery.md).
//
// Detection only: nothing here cancels, refunds or changes any amount. The
// only Stripe write is metadata on the duplicate subscription. Two markers:
//   - DUPLICATE_METADATA_KEY is written on detection and makes the duplicate
//     searchable in the Dashboard. It does NOT mean anyone was told.
//   - ALERTED_METADATA_KEY is written only after Resend accepted the alert
//     email, and is what stops repeat alerts.

export const DUPLICATE_METADATA_KEY = 'qbrdeck_duplicate_of'
export const ALERTED_METADATA_KEY   = 'qbrdeck_alerted_at'

export interface DuplicateSubscriptionReport {
  workspaceId:              string
  authoritativeId:          string
  duplicateId:              string
  customerId:               string
  priceId:                  string | null
  status:                   string
  latestInvoiceId:          string | null
  invoiceStatus:            string | null
  amountPaid:               number | null
  currency:                 string | null
  paymentIntentId:          string | null
  chargeId:                 string | null
  source:                   string
}

const idOf = (ref: string | { id: string } | null | undefined): string | null =>
  !ref ? null : typeof ref === 'string' ? ref : ref.id

async function describeDuplicate(
  workspaceId: string,
  authoritativeId: string,
  duplicate: Stripe.Subscription,
  source: string,
): Promise<DuplicateSubscriptionReport> {
  const latestInvoiceId = idOf(duplicate.latest_invoice as any)
  let invoice: Stripe.Invoice | null = null
  if (latestInvoiceId) {
    try {
      invoice = await stripe.invoices.retrieve(latestInvoiceId)
    } catch (err: any) {
      console.error(`[billing] could not load invoice ${latestInvoiceId} for duplicate ${duplicate.id}: ${err?.message}`)
    }
  }
  return {
    workspaceId,
    authoritativeId,
    duplicateId:     duplicate.id,
    customerId:      idOf(duplicate.customer as any) ?? '',
    priceId:         duplicate.items?.data?.[0]?.price?.id ?? null,
    status:          duplicate.status,
    latestInvoiceId,
    invoiceStatus:   invoice?.status ?? null,
    amountPaid:      invoice?.amount_paid ?? null,
    currency:        invoice?.currency ?? null,
    paymentIntentId: idOf(invoice?.payment_intent as any),
    chargeId:        idOf(invoice?.charge as any),
    source,
  }
}

// Throws ONLY when the alert email could not be delivered: the event is then
// marked FAILED and Stripe redelivers it, which retries the alert. That is
// safe because a duplicate's event changes no workspace state. Every other
// failure is logged only. The error log is written first, so detection
// survives a Stripe or email outage.
//
// Delivery is at least once: events for one duplicate that arrive together
// may each send the email before the first marks it as alerted.
export async function reportDuplicateSubscription(
  workspaceId: string,
  authoritativeId: string,
  duplicate: Stripe.Subscription,
  source: string,
): Promise<void> {
  const to      = process.env.BILLING_ALERT_EMAIL
  const flagged = !!duplicate.metadata?.[DUPLICATE_METADATA_KEY]

  // Flagged but never alerted is suppressed only while there is no address to
  // alert; once one is configured, the next event for the duplicate sends it.
  if (duplicate.metadata?.[ALERTED_METADATA_KEY] || (flagged && !to)) {
    console.warn(`[billing] duplicate subscription ${duplicate.id} for workspace ${workspaceId} already reported`)
    return
  }

  const report = await describeDuplicate(workspaceId, authoritativeId, duplicate, source)
  console.error(`[billing] DUPLICATE_SUBSCRIPTION ${JSON.stringify(report)}`)

  // Written once only: each metadata write makes Stripe send another
  // customer.subscription.updated, so rewriting it here would loop.
  if (!flagged) {
    await markDuplicate(duplicate.id, {
      [DUPLICATE_METADATA_KEY]: authoritativeId,
      qbrdeck_workspace_id:     workspaceId,
      qbrdeck_flagged_at:       new Date().toISOString(),
    })
  }

  if (!to) {
    console.warn('[billing] BILLING_ALERT_EMAIL is not set; duplicate subscription reported in logs and Stripe metadata only')
    return
  }
  await sendAlertEmail(to, report)
  await markDuplicate(duplicate.id, { [ALERTED_METADATA_KEY]: new Date().toISOString() })
}

async function markDuplicate(subscriptionId: string, metadata: Record<string, string>): Promise<void> {
  try {
    await stripe.subscriptions.update(subscriptionId, { metadata })
  } catch (err: any) {
    console.error(`[billing] could not flag duplicate subscription ${subscriptionId}: ${err?.message}`)
  }
}

async function sendAlertEmail(to: string, report: DuplicateSubscriptionReport): Promise<void> {
  const { Resend } = await import('resend')
  const resend = new Resend(process.env.RESEND_API_KEY)
  const rows = Object.entries(report)
    .map(([k, v]) => `<tr><td style="padding:2px 8px"><b>${k}</b></td><td style="padding:2px 8px">${String(v ?? '—')}</td></tr>`)
    .join('')
  // Resend resolves with { error } for API-level failures (bad key, unverified
  // domain, rate limit) and throws only on network ones; both must count.
  // The key makes Resend drop an identical alert sent again after a crash.
  const idempotencyKey = `duplicate-subscription/${createHash('sha256').update(`${to}\n${rows}`).digest('hex').slice(0, 40)}`
  const { data, error } = await resend.emails.send({
    from:    'billing@misecuretechsolutions.com',
    to,
    subject: `[QBR Deck] Duplicate subscription needs review — workspace ${report.workspaceId}`,
    html: `
      <div style="font-family: sans-serif; max-width: 640px;">
        <p>A second live subscription was found for a workspace that already has one.
        The workspace stays on its original subscription; the duplicate was NOT canceled
        or refunded. Follow docs/runbooks/duplicate-subscription-recovery.md.</p>
        <table>${rows}</table>
      </div>`,
  }, { idempotencyKey })
  if (error) throw new Error(`duplicate subscription alert email failed for ${report.duplicateId}: ${error.message}`)
  console.log(`[billing] duplicate subscription alert for ${report.duplicateId} accepted by Resend (${data?.id})`)
}
