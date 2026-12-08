import React, { Suspense } from 'react';
import { LoginPortal } from '@/components/auth/LoginPortal';

export const metadata = {
  title: 'Sign In — Everytime Creamery',
  description: 'Owner Back Office and Staff POS Authentication for Everytime Creamery',
};

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-background flex items-center justify-center text-xs text-muted-foreground">
          Loading Everytime Creamery Sign In...
        </div>
      }
    >
      <LoginPortal defaultMode="staff" />
    </Suspense>
  );
}
