import React, { Suspense } from 'react';
import { connection } from 'next/server';
import { requireStaff } from '@/lib/auth/rbac';
import { StaffPOS, type AuthenticatedStaffActor } from '@/components/staff/StaffPOS';

async function StaffContent() {
  await connection();
  const auth = await requireStaff({ redirectUrl: '/owner/login?redirect=/staff' });
  const authenticatedActor: AuthenticatedStaffActor = {
    authType: auth.authType,
    staffMemberId: auth.staffSession?.staffMemberId ?? null,
    fullName: auth.profile.full_name,
    employeeCode: auth.profile.cashier_code ?? null,
    role: auth.profile.role,
    storeId: auth.profile.store_id ?? null,
  };

  const actorKey = `${authenticatedActor.authType}:${authenticatedActor.staffMemberId ?? auth.user.id}:${authenticatedActor.role}`;

  return <StaffPOS key={actorKey} authenticatedActor={authenticatedActor} />;
}

export default function StaffPage() {
  return (
    <Suspense fallback={<div className="p-4 text-xs text-[#777777]">Loading Staff POS...</div>}>
      <StaffContent />
    </Suspense>
  );
}
