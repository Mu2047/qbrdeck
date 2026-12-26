# Runbook: duplicate subscription recovery

A workspace can end up with **two live Stripe subscriptions**. For example, a
Checkout Session opened before the workspace subscribed may be paid after it
subscribed. The app limits this risk but can't rule it out:

- one payable Checkout Session per workspace
- 30-minute session expiry
- leftover sessions expired on activation
- Stripe's "Limit customers to one subscription" setting

When it happens, the customer has been **charged twice**. The workspace stays
on its original subscription, and the second one is reported. **Nothing is
cancelled or refunded automatically.** An operator follows this runbook.

## 1. Find the duplicate

The duplicate is reported in any of these places:

- **Email** to `BILLING_ALERT_EMAIL`, with the subject
  "Duplicate subscription needs review — workspace …". Only sent if that
  variable is set.
- **Vercel logs:** search `DUPLICATE_SUBSCRIPTION`. Logs are kept for about
  1 hour only, so don't rely on them.
- **Stripe Dashboard → Subscriptions:** the duplicate carries the metadata
  `qbrdeck_duplicate_of = <original subscription id>`, plus
  `qbrdeck_workspace_id` and `qbrdeck_flagged_at`.

Each report lists these fields: `workspaceId`, `authoritativeId` (keep this
one), `duplicateId` (cancel this one), `customerId`, `priceId`,
`latestInvoiceId`, `invoiceStatus`, `amountPaid`, `currency`,
`paymentIntentId`, `chargeId`.

## 2. Verify before touching anything

1. In Stripe, open the customer `customerId`. Confirm that `metadata.workspaceId`
   equals `workspaceId` and that it has **two** live subscriptions.
2. Confirm the workspace's stored subscription is `authoritativeId`: the
   Billing page shows the original plan. If it shows the duplicate's plan,
   **stop** and escalate. The app adopted the wrong one.
3. Stripe Dashboard → Developers → Webhooks → the endpoint: confirm there are
   **no pending or failing deliveries** for this customer. Wait for retries to
   finish before you continue.
4. Ask the customer which plan they meant to buy, if it isn't clear. If they
   want the duplicate's plan instead, the right fix is a Portal plan change on
   the **original** subscription after recovery, not keeping the duplicate.

## 3. Cancel ONLY the duplicate

Cancel `duplicateId`:

- **Immediately**, not at period end.
- **Without proration** (no credit note), because the refund happens in step 4.

Use either the Dashboard (Subscription → Cancel → "Immediately", no prorated
credit) or the CLI from PowerShell:

```
stripe subscriptions cancel <duplicateId> --confirm [--live]
```

> **Never cancel `authoritativeId`.** If the original is cancelled while the
> duplicate is still live, the webhook adopts the duplicate. The workspace then
> moves to the duplicate's plan and its monthly usage restarts.

After the `customer.subscription.deleted` event is delivered, the workspace is
unchanged: same plan and same usage counters.

## 4. Refund the duplicate's charge (separate approval required)

LIVE refunds are a financial action. **Get approval before refunding**, and
record who approved it.

1. Open the invoice `latestInvoiceId` and check that `amountPaid` and
   `currency` match the report.
2. Refund the full charge `chargeId`, or payment intent `paymentIntentId`, with
   reason `duplicate`. Use either the Dashboard (Payments → the payment →
   Refund) or the CLI:

   ```
   stripe refunds create -d payment_intent=<paymentIntentId> -d reason=duplicate [--live]
   ```

3. `amountPaid`, and any amount you pass to Stripe, is in the currency's
   **minor units**, which differ per currency:

   | Currency | Decimals | To read `amountPaid` | Example (Solo)         |
   | -------- | -------- | -------------------- | ---------------------- |
   | USD      | 2        | divide by 100        | `4900` = USD 49        |
   | GMD      | 2        | divide by 100        | `200000` = GMD 2,000   |
   | XOF      | 0        | use as is            | `15000` = XOF 15,000   |

   The command above passes no `amount`, so Stripe refunds the full payment
   whatever the currency. Prefer that. If you must pass `amount`, use these
   same units: GMD 2,000 is `amount=200000`, XOF 15,000 is `amount=15000`.
   The Dashboard takes the normal amount (2,000.00 or 15,000) instead.

## 5. Close out

1. Expire any of the customer's remaining open Checkout Sessions:
   Dashboard → Payments → Checkout sessions, filtered by customer.
2. Confirm in Stripe that exactly one live subscription remains: `authoritativeId`.
3. Confirm on the workspace's Billing page that the plan, usage and clients are
   unchanged.
4. Tell the customer the duplicate was cancelled and refunded. Refunds take
   5–10 business days to appear.
5. Record the incident with the workspace id, both subscription ids, the
   refund id and the approver.

## Notes

- **Repeat reports:** once Resend accepts the alert email, the duplicate gets
  `qbrdeck_alerted_at` and later events are logged as "already reported". Events
  that arrive together can each send the email, so expect an occasional repeat.
- **Failed alert email:** the webhook event fails on purpose so that Stripe
  redelivers it and the alert is tried again. A duplicate that has
  `qbrdeck_duplicate_of` but no `qbrdeck_alerted_at` was never emailed.
- **Separate workspaces:** two workspaces owned by the same person have
  separate Stripe customers. A subscription on each is **not** a duplicate.
- **Upgrades:** a Portal upgrade changes the original subscription in place
  and is never reported.
