import Link from 'next/link'
import { AlertTriangle } from 'lucide-react'
import { getPaymentWarningMessage, type SubscriptionAccess } from '@/lib/subscription-access'

// Shown while a payment is overdue and gone once it is settled: it reads the
// same stored state as the access checks, so it can't disagree with them.
export function PaymentWarning({
  subscription,
  canManageBilling,
  linkToBilling = false,
}: {
  subscription: SubscriptionAccess | null
  canManageBilling: boolean
  linkToBilling?: boolean
}) {
  const message = subscription ? getPaymentWarningMessage(subscription) : null
  if (!message) return null

  return (
    <div role="alert" className="flex items-start gap-3 p-4 mb-8 rounded-lg bg-red-50 border border-red-200">
      <AlertTriangle size={16} className="text-red-600 mt-0.5 flex-shrink-0" />
      <p className="text-sm text-red-800">
        {message}{' '}
        {!canManageBilling && 'Only the workspace owner can do this.'}
        {canManageBilling && linkToBilling && (
          <Link href="/dashboard/billing" className="font-medium underline">Go to Billing</Link>
        )}
        {canManageBilling && !linkToBilling && 'Use Manage Subscription below.'}
      </p>
    </div>
  )
}
