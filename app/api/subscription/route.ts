import { auth } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'
import { getWorkspaceMembership } from '@/lib/workspace'
import { getEffectivePlan } from '@/lib/subscription-access'
import { shouldResetPeriod } from '@/lib/limits'

export async function GET() {
  const { userId: clerkId } = auth()
  if (!clerkId) return NextResponse.json({ subscription: null })

  const membership = await getWorkspaceMembership(clerkId)
  if (!membership?.subscription) return NextResponse.json({ subscription: null })

  const sub = membership.subscription

  // Display plan is the canonical effective plan: an ended or never-paid
  // subscription is not shown as a current paid plan.
  const plan = getEffectivePlan(sub)

  // The stored FREE counters are only zeroed by the next generation or export,
  // so a new month must already read as 0 here: the generate page blocks on
  // this count and would otherwise never let that next generation happen.
  const freeResetDue = plan === 'FREE' && shouldResetPeriod(new Date(sub.periodStart))

  return NextResponse.json({
    subscription: {
      status:      'active',
      plan,
      renewsAt:    null,
      qbrCount:    freeResetDue ? 0 : sub.qbrCount,
      exportCount: freeResetDue ? 0 : sub.exportCount,
    },
  })
}