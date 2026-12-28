import { NextRequest, NextResponse } from 'next/server';
import { authenticateStaffWithPin } from '@/lib/auth/staff-auth';
import {
  STAFF_SESSION_COOKIE_NAME,
  getStaffSessionCookieOptions,
} from '@/lib/auth/staff-session';
import {
  clearBillingActivationWarningCookie,
  setBillingActivationWarningCookie,
} from '@/lib/billing/auto-activate';

export async function POST(request: NextRequest) {
  let body: { employeeCode?: unknown; pin?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON request body.' },
      { status: 400 }
    );
  }

  const employeeCode =
    typeof body.employeeCode === 'string' ? body.employeeCode : '';
  const pin = typeof body.pin === 'string' ? body.pin : '';

  const forwardedFor = request.headers.get('x-forwarded-for');
  const realIp = request.headers.get('x-real-ip');
  const ipAddress =
    (forwardedFor ? forwardedFor.split(',')[0]?.trim() : null) ||
    (realIp ? realIp.trim() : null) ||
    null;
  const userAgent = request.headers.get('user-agent') || null;

  const result = await authenticateStaffWithPin({
    employeeCode,
    pin,
    ipAddress,
    userAgent,
  });

  if (!result.success) {
    const status =
      result.code === 'VALIDATION_ERROR'
        ? 400
        : result.code === 'RATE_LIMITED'
          ? 429
          : result.code === 'SERVER_ERROR'
            ? 500
            : 401;

    return NextResponse.json(
      { success: false, error: result.error },
      { status }
    );
  }

  const response = NextResponse.json({
    success: true,
    billingActivation: result.billingActivation,
    ...(result.billingActivation.warning
      ? { billingWarning: result.billingActivation.warning }
      : {}),
    staff: {
      id: result.session.staffMemberId,
      fullName: result.session.fullName,
      employeeCode: result.session.employeeCode,
      storeId: result.session.storeId,
      role: 'staff',
      expiresAt: result.session.expiresAt,
    },
  });

  response.cookies.set(
    STAFF_SESSION_COOKIE_NAME,
    result.rawToken,
    getStaffSessionCookieOptions()
  );

  if (result.billingActivation.activated) {
    clearBillingActivationWarningCookie(response.cookies, request.cookies);
  } else if (result.billingActivation.warning) {
    setBillingActivationWarningCookie(
      response.cookies,
      result.billingActivation.warning
    );
  }

  return response;
}
