import { auth } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'
import { getWorkspaceMembership } from '@/lib/workspace'
import { getEffectivePlan } from '@/lib/subscription-access'

export async function GET() {
  const { userId: clerkId } = auth()
  if (!clerkId) return NextResponse.json({ subscription: null })

  const membership = await getWorkspaceMembership(clerkId)
  if (!membership?.subscription) return NextResponse.json({ subscription: null })

  const sub = membership.subscription

  // Display plan is the canonical effective plan: an ended or never-paid
  // subscription is not shown as a current paid plan.
  return NextResponse.json({
    subscription: {
      status:      'active',
      plan:        getEffectivePlan(sub),
      renewsAt:    null,
      qbrCount:    sub.qbrCount,
      exportCount: sub.exportCount,
    },
  })
}