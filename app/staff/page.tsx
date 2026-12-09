import React, { Suspense } from 'react';
import { cookies } from 'next/headers';
import { connection } from 'next/server';
import { requireStaff } from '@/lib/auth/rbac';
import { readBillingActivationWarningCookie } from '@/lib/billing/auto-activate';
import { StaffPOS, type AuthenticatedStaffActor } from '@/components/staff/StaffPOS';

async function StaffContent() {
  await connection();
  const auth = await requireStaff({ redirectUrl: '/owner/login?redirect=/staff' });
  const authenticatedActor: AuthenticatedStaffActor = {
    authType: auth.authType,
    actorId: auth.user.id,
    staffMemberId: auth.staffSession?.staffMemberId ?? null,
    fullName: auth.profile.full_name,
    employeeCode: auth.profile.cashier_code ?? null,
    role: auth.profile.role,
    storeId: auth.profile.store_id ?? null,
  };

  const actorKey = `${authenticatedActor.authType}:${authenticatedActor.staffMemberId ?? auth.user.id}:${authenticatedActor.role}`;
  const cookieStore = await cookies();
  const initialBillingWarning = readBillingActivationWarningCookie(cookieStore);

  return (
    <StaffPOS
      key={actorKey}
      authenticatedActor={authenticatedActor}
      initialBillingWarning={initialBillingWarning}
    />
  );
}

export default function StaffPage() {
  return (
    <Suspense fallback={<div className="p-4 text-xs text-muted-foreground">Loading Staff POS...</div>}>
      <StaffContent />
    </Suspense>
  );
}
