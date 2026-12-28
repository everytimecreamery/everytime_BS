'use client';

import React from 'react';
import { LoginPortal } from '@/components/auth/LoginPortal';

export function OwnerLoginForm() {
  return <LoginPortal defaultMode="owner" />;
}
