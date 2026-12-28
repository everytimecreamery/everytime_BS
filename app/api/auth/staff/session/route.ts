import { NextRequest, NextResponse } from 'next/server';
import {
  STAFF_SESSION_COOKIE_NAME,
  clearStaffSessionCookie,
  readCookieFromStore,
  validateStaffSessionToken,
} from '@/lib/auth/staff-session';

export async function GET(request: NextRequest) {
  const rawToken = readCookieFromStore(
    request.cookies,
    STAFF_SESSION_COOKIE_NAME
  );

  if (!rawToken) {
    return NextResponse.json(
      { authenticated: false, error: 'Authentication required.' },
      { status: 401 }
    );
  }

  const session = await validateStaffSessionToken(rawToken);
  if (!session) {
    const response = NextResponse.json(
      { authenticated: false, error: 'Staff session expired or revoked.' },
      { status: 401 }
    );
    clearStaffSessionCookie(response.cookies);
    return response;
  }

  return NextResponse.json({
    authenticated: true,
    staff: {
      id: session.staffMemberId,
      fullName: session.fullName,
      employeeCode: session.employeeCode,
      storeId: session.storeId,
      role: 'staff',
      expiresAt: session.expiresAt,
    },
  });
}
