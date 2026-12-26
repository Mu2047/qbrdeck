# Commercial release plan: USD, GMD and XOF (PR #50)

**Status: prepared, not executed.** One coordinated release for all three
currencies. Every step marked LIVE needs its own approval. No step cancels a
subscription, issues a refund, changes a price or plan limit, or runs a
migration.

Run commands in PowerShell. In Git Bash, `/v1/...` paths get mangled.

## Order

1. Preview certification passes for USD, GMD and XOF.
2. LIVE check for existing duplicates (read-only).
3. `BILLING_ALERT_EMAIL` set for Production.
4. LIVE Portal corrections, all three configurations.
5. LIVE single-subscription protection.
6. Merge and promote. A new environment variable only reaches new deployments.
   GMD and XOF stay off at this point.
7. Expire the affected legacy open sessions, then repeat step 2.
8. Controlled regional activation (next section).
9. Public launch.

## Controlled regional activation (Production)

No code change is needed. `lib/billing/regional-prices.ts` reads two
Production variables, and each change needs a new deployment to take effect:

| Stage       | `BILLING_PRODUCTION_REGIONS` | `BILLING_PRODUCTION_TEST_WORKSPACES` |
| ----------- | ---------------------------- | ------------------------------------ |
| Off         | not set                      | not set                              |
| Controlled  | `GM,XOF_ZONE`                | approved workspace ids               |
| Public      | `GM,XOF_ZONE`                | **removed**                          |

**Set the workspace list before, or together with, the regions.** An empty
list means everyone can buy.

In the controlled stage, for each currency with a real payment: subscribe,
open the Portal and confirm it shows that currency's prices only, upgrade and
check the prorated charge, schedule a downgrade, then cancel at period end.
These are real charges and need approval.

To stop new regional sales, remove the region from
`BILLING_PRODUCTION_REGIONS` and redeploy. Keep the `STRIPE_PRICE_*` variables
so existing subscribers are still recognized.

## Check for existing duplicates (LIVE, read-only)

The queries were validated in TEST mode. This only lists data.

```powershell
$mode = @('--live')
function Get-AllStripe([string[]]$cmd) {
  $after = $null
  do {
    $a = $cmd + @('--limit','100')
    if ($after) { $a += @('--starting-after', $after) }
    $p = (& stripe @a @mode) | Out-String | ConvertFrom-Json
    if ($null -eq $p.data) { throw "Stripe list failed: $cmd" }
    $p.data
    if ($p.data.Count) { $after = $p.data[-1].id }
  } while ($p.has_more)
}
$billing = 'active','trialing','past_due','unpaid','paused'
$subs = @(Get-AllStripe @('subscriptions','list','--status','all') | Where-Object { $billing -contains $_.status })
$dups = @($subs | Group-Object customer | Where-Object Count -gt 1)
"customers with more than one billing subscription: $($dups.Count)"
$dups | ForEach-Object { $_.Group } | Sort-Object customer, created |
  Select-Object customer, id, status, created, currency, latest_invoice | Format-Table -AutoSize
```

For each customer found, follow `duplicate-subscription-recovery.md`. The old
code moved workspaces to the **newer** subscription, so the subscription the
workspace stores may not be the original. Check it before choosing which one
to cancel.

## Expire affected legacy open sessions (LIVE)

Sessions created before the release stay payable for up to 24 hours.
"Affected" means an open subscription session whose customer already has a
billing subscription. Run this **after** promotion, because the old code keeps
creating 24-hour sessions until then. It continues from the block above.

```powershell
$subscribed = @($subs | ForEach-Object { $_.customer })
$affected = @(Get-AllStripe @('checkout','sessions','list','--status','open') |
  Where-Object { $_.mode -eq 'subscription' -and $subscribed -contains $_.customer })
$affected | Select-Object id, customer, created, expires_at | Format-Table -AutoSize
```

Review the list and get approval. Then, for each id:

```powershell
stripe checkout sessions expire <session id> --live
```

Expiring a session is final, but the customer can start a new checkout. Other
legacy sessions are handled by the new code when the workspace next checks out
or subscribes, and all of them are gone 24 hours after promotion.

## Production billing alert

```powershell
vercel env add BILLING_ALERT_EMAIL production
```

Enter the approved operational address at the prompt. The variable does not
exist in Production yet. Until it does, duplicates are only logged and flagged
in Stripe.

## LIVE Portal corrections

Compared with the TEST configurations on 2026-12-14. Products and prices are
not part of the correction.

| Currency | Configuration                     | Downgrades wait for renewal | Cancel at period end | Invoice history |
| -------- | --------------------------------- | --------------------------- | -------------------- | --------------- |
| USD      | `bpc_1TbZ03QZ9Ibszi22NvKWeIIm`    | **off → on**                | on                   | on              |
| GMD      | `bpc_1UbRI9QZ9Ibszi22LTW0f1gT`    | **off → on**                | **off → on**         | **off → on**    |
| XOF      | `bpc_1UbRVqQZ9Ibszi22Pfa4f0LC`    | **off → on**                | **off → on**         | **off → on**    |

Until this is corrected, a LIVE downgrade applies at once instead of at
renewal, and GMD and XOF customers cannot cancel in the Portal.

USD:

```powershell
stripe billing_portal configurations update bpc_1TbZ03QZ9Ibszi22NvKWeIIm --live `
  -d "features[subscription_update][schedule_at_period_end][conditions][0][type]=decreasing_item_amount"
```

GMD and XOF, once for each id:

```powershell
stripe billing_portal configurations update <configuration id> --live `
  -d "features[subscription_update][schedule_at_period_end][conditions][0][type]=decreasing_item_amount" `
  -d "features[subscription_cancel][enabled]=true" `
  -d "features[subscription_cancel][mode]=at_period_end" `
  -d "features[invoice_history][enabled]=true"
```

Save each configuration before changing it. Afterwards, retrieve it again and
confirm that the products, prices and `always_invoice` proration are unchanged.

## LIVE single-subscription protection

Dashboard, LIVE mode → Settings → Checkout and Payment Links → Subscriptions:
limit customers to one subscription.

- It only works while the no-code Customer Portal **login link** is enabled.
  Disabling the link silently disables the protection.
- Stripe matches on the Customer **or the email address**. One person can own
  several workspaces here, each with its own Stripe customer and the same
  email. **Do not enable it in LIVE until TEST shows that a second workspace
  with the same email can still subscribe.**

## Recovery

Follow `duplicate-subscription-recovery.md`. Cancellations and refunds are
manual, and each needs its own approval.

## Rollback

Promote the previous Production deployment. There is no schema change to undo.
Rolling back brings back 24-hour sessions and the adoption of a second
subscription, so run the duplicate check again afterwards.
