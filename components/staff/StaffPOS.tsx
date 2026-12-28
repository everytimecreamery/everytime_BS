'use client';

import React from 'react';
import { StaffPOSWorkspace } from './pos/StaffPOSWorkspace';

export interface AuthenticatedStaffActor {
  authType: 'supabase' | 'staff_pin';
  actorId?: string | null;
  staffMemberId: string | null;
  fullName: string;
  employeeCode: string | null;
  role: 'staff' | 'owner';
  storeId: string | null;
}

interface StaffPOSProps {
  authenticatedActor?: AuthenticatedStaffActor;
  initialBillingWarning?: string | null;
}

export function StaffPOS({
  authenticatedActor,
  initialBillingWarning = null,
}: StaffPOSProps) {
  return (
    <StaffPOSWorkspace
      authenticatedActor={authenticatedActor}
      initialBillingWarning={initialBillingWarning}
    />
  );
}
