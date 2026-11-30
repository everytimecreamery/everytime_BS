'use client';

import React from 'react';
import { StaffPOSWorkspace } from './pos/StaffPOSWorkspace';

export interface AuthenticatedStaffActor {
  authType: 'supabase' | 'staff_pin';
  staffMemberId: string | null;
  fullName: string;
  employeeCode: string | null;
  role: 'staff' | 'owner';
  storeId: string | null;
}

interface StaffPOSProps {
  authenticatedActor?: AuthenticatedStaffActor;
}

export function StaffPOS({ authenticatedActor }: StaffPOSProps) {
  return <StaffPOSWorkspace authenticatedActor={authenticatedActor} />;
}
