import { NextRequest, NextResponse } from 'next/server';
import {
  STAFF_SESSION_COOKIE_NAME,
  clearStaffSessionCookie,
  readCookieFromStore,
  revokeStaffSessionByToken,
} from '@/lib/auth/staff-session';

export async function POST(request: NextRequest) {
  const rawToken = readCookieFromStore(
    request.cookies,
    STAFF_SESSION_COOKIE_NAME
  );

  if (rawToken) {
    await revokeStaffSessionByToken(rawToken, 'USER_LOGOUT');
  }

  const response = NextResponse.json({ success: true });
  clearStaffSessionCookie(response.cookies);
  return response;
}
