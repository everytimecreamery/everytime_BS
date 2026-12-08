import { NextRequest, NextResponse } from 'next/server';
import {
  STAFF_SESSION_COOKIE_NAME,
  clearStaffSessionCookie,
  logoutStaffSessionByToken,
  readCookieFromStore,
} from '@/lib/auth/staff-session';
import { clearBillingActivationWarningCookie } from '@/lib/billing/auto-activate';

export async function POST(request: NextRequest) {
  const rawToken = readCookieFromStore(
    request.cookies,
    STAFF_SESSION_COOKIE_NAME
  );

  const result = rawToken
    ? await logoutStaffSessionByToken(rawToken, 'USER_LOGOUT', 'Staff logout')
    : {
        success: true,
        idempotent: true,
        loggedOut: false,
        billingStopped: false,
        staffSessionId: null,
        billingSessionId: null,
        terminalId: null,
      };

  if (!result.success) {
    // Preserve staff session cookie so the user retains a safe retry path
    // while billing state remains intact.
    return NextResponse.json(
      {
        success: false,
        error:
          result.error ||
          'Failed to sign out and stop billing. Please try again.',
        billingStopped: false,
        idempotent: false,
      },
      { status: 500 }
    );
  }

  const response = NextResponse.json({
    success: true,
    billingStopped: result.billingStopped,
    idempotent: result.idempotent,
  });
  clearStaffSessionCookie(response.cookies);
  clearBillingActivationWarningCookie(response.cookies, request.cookies);
  return response;
}
