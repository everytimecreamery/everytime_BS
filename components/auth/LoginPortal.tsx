'use client';

import React, { useLayoutEffect, useRef, useState, useTransition } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { BrandLogo } from '@/components/shared/BrandLogo';
import { ThemeToggle } from '@/components/theme/ThemeToggle';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  loginOwnerAction,
  loginStaffPinAction,
  type AuthActionResult,
} from '@/app/owner/login/actions';
import {
  isIndexedDBAvailable,
  offlineRecordToPosOrder,
} from '@/lib/offline/indexedDb';
import { clearStaleAuthRequirementsAfterStaffRelogin } from '@/lib/offline/syncEngine';
import {
  clearStaleAuthRequirementsInOrderHistory,
  syncIndexedDbRecordsToHistoryMirror,
} from '@/lib/pos/orderHistory';
import {
  ShieldCheck,
  Mail,
  Lock,
  Eye,
  EyeOff,
  AlertCircle,
  Loader2,
  CheckCircle2,
  Store,
  ArrowRight,
  KeyRound,
  UserCheck,
} from 'lucide-react';

export type LoginMode = 'owner' | 'staff';

interface LoginPortalProps {
  defaultMode?: LoginMode;
}

const EMPLOYEE_CODE_REGEX = /^[A-Za-z0-9_-]{1,20}$/;
const PIN_REGEX = /^\d{4,8}$/;

export function LoginPortal({ defaultMode = 'owner' }: LoginPortalProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlError = searchParams.get('error');
  const urlMode = searchParams.get('mode');
  const rawRedirect = searchParams.get('redirect');

  const staffRedirectTarget =
    rawRedirect === '/staff' || (rawRedirect?.startsWith('/staff/') ?? false)
      ? rawRedirect
      : null;

  const derivedUrlMode: LoginMode | null =
    urlError === 'unauthorized'
      ? 'owner'
      : urlMode === 'staff' || staffRedirectTarget !== null
        ? 'staff'
        : urlMode === 'owner'
          ? 'owner'
          : null;

  const urlContextKey = `${urlMode ?? ''}|${urlError ?? ''}|${staffRedirectTarget ?? ''}`;

  const [modeOverride, setModeOverride] = useState<{
    contextKey: string;
    mode: LoginMode;
  } | null>(null);
  const selectedMode: LoginMode | null =
    modeOverride && modeOverride.contextKey === urlContextKey
      ? modeOverride.mode
      : null;
  const mode: LoginMode = selectedMode ?? derivedUrlMode ?? defaultMode;

  const urlErrorMessage =
    urlError === 'unauthorized'
      ? 'Access restricted: Owner credentials required to access this portal.'
      : urlError === 'deactivated'
        ? 'This account has been deactivated by the store owner.'
        : urlError === 'session_expired'
          ? 'Your session has expired. Please log in again to continue.'
          : null;

  // Owner credentials state
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Staff credentials state
  const [employeeCode, setEmployeeCode] = useState('');
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);

  const [formError, setFormError] = useState<string | null>(null);
  const [dismissedUrlErrorKey, setDismissedUrlErrorKey] = useState<string | null>(
    null
  );
  const [successState, setSuccessState] = useState<{
    contextKey: string;
    message: string;
  } | null>(null);
  const [mirrorWarningState, setMirrorWarningState] = useState<{
    contextKey: string;
    message: string;
  } | null>(null);
  const [isPending, startTransition] = useTransition();
  const isSubmittingRef = useRef(false);

  const urlErrorKey = urlError ? urlContextKey : null;
  const urlErrorDismissed = Boolean(
    urlErrorKey && dismissedUrlErrorKey === urlErrorKey
  );
  const successMessage =
    successState && successState.contextKey === urlContextKey
      ? successState.message
      : null;
  const mirrorWarningMessage =
    mirrorWarningState && mirrorWarningState.contextKey === urlContextKey
      ? mirrorWarningState.message
      : null;

  // Reset transient submission, redirect, mode override, and secret input state
  // whenever Next.js <Activity> hides this route on navigation away or when
  // route search params change (e.g. middleware redirect back to /owner/login).
  useLayoutEffect(() => {
    return () => {
      isSubmittingRef.current = false;
      setSuccessState(null);
      setMirrorWarningState(null);
      setFormError(null);
      setModeOverride(null);
      setDismissedUrlErrorKey(null);
      setPassword('');
      setPin('');
      setShowPassword(false);
      setShowPin(false);
    };
  }, [urlContextKey]);

  const activeError = formError ?? (!urlErrorDismissed ? urlErrorMessage : null);

  const clearErrors = () => {
    if (formError) setFormError(null);
    if (urlErrorKey && dismissedUrlErrorKey !== urlErrorKey) {
      setDismissedUrlErrorKey(urlErrorKey);
    }
  };

  const handleSwitchMode = (nextMode: LoginMode) => {
    if (isSubmittingRef.current || isPending || Boolean(successMessage)) return;
    setModeOverride({ contextKey: urlContextKey, mode: nextMode });
    setFormError(null);
    setMirrorWarningState(null);
    if (urlErrorKey) {
      setDismissedUrlErrorKey(urlErrorKey);
    }
  };

  const handleOwnerSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSubmittingRef.current || Boolean(successMessage)) {
      return;
    }
    setFormError(null);

    if (!email.trim() || !password) {
      setFormError('Please enter both your email address and password.');
      return;
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email.trim())) {
      setFormError('Please enter a valid email address.');
      return;
    }

    const formData = new FormData();
    formData.append('email', email.trim());
    formData.append('password', password);

    const submitContextKey = urlContextKey;
    isSubmittingRef.current = true;
    startTransition(async () => {
      try {
        const result: AuthActionResult = await loginOwnerAction(null, formData);
        if (result.success) {
          setSuccessState({
            contextKey: submitContextKey,
            message: 'Credentials verified! Loading Owner Portal...',
          });
          router.replace('/owner');
        } else {
          isSubmittingRef.current = false;
          setFormError(
            result.error || 'Authentication failed. Please check your credentials.'
          );
        }
      } catch {
        isSubmittingRef.current = false;
        setFormError('An unexpected network error occurred. Please try again.');
      }
    });
  };

  const handleStaffSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSubmittingRef.current || Boolean(successMessage)) {
      return;
    }
    setFormError(null);
    setMirrorWarningState(null);

    const trimmedCode = employeeCode.trim().toUpperCase();
    if (!trimmedCode || !pin) {
      setFormError('Please enter both your employee code and PIN.');
      return;
    }

    if (!EMPLOYEE_CODE_REGEX.test(trimmedCode)) {
      setFormError(
        'Employee code must be 1–20 characters using letters, numbers, hyphens, or underscores.'
      );
      return;
    }

    if (!PIN_REGEX.test(pin)) {
      setFormError('PIN must be 4 to 8 numeric digits.');
      return;
    }

    const formData = new FormData();
    formData.append('employeeCode', trimmedCode);
    formData.append('pin', pin);

    const submitContextKey = urlContextKey;
    isSubmittingRef.current = true;
    startTransition(async () => {
      try {
        const result: AuthActionResult = await loginStaffPinAction(
          null,
          formData
        );
        if (result.success) {
          if (result.staff?.id && result.staff?.storeId) {
            const verifiedActor = {
              authType: 'staff_pin' as const,
              role: 'staff' as const,
              storeId: result.staff.storeId,
              staffMemberId: result.staff.id,
              actorId: result.staff.id,
            };
            let mirrorWarning: string | null = null;
            try {
              let mirrorClearedIds: string[] = [];
              let durableClearSucceeded = true;
              const useIdb = isIndexedDBAvailable();
              if (useIdb) {
                const clearRes =
                  await clearStaleAuthRequirementsAfterStaffRelogin({
                    actor: verifiedActor,
                    serverVerified: true,
                  });
                if (!clearRes.executed || clearRes.failed) {
                  // The durable clear did not happen, so the mirror must not lead it.
                  // StaffPOSWorkspace retries after mount.
                  durableClearSucceeded = false;
                } else {
                  mirrorClearedIds = clearRes.clearedIds;
                  const mirrorRes = syncIndexedDbRecordsToHistoryMirror(
                    clearRes.updatedRecords.map(offlineRecordToPosOrder)
                  );
                  if (!mirrorRes.ok) {
                    mirrorWarning = mirrorRes.quotaExceeded
                      ? 'Local order history mirror storage is full. Durable offline records are preserved and will refresh after opening POS.'
                      : mirrorRes.error ||
                        'Local order history mirror could not be refreshed. Durable offline records are preserved and will refresh after opening POS.';
                    console.warn(
                      'Staff login order-history mirror write failed (non-fatal; durable IndexedDB preserved):',
                      mirrorWarning
                    );
                  }
                }
              }
              if (durableClearSucceeded && !mirrorWarning) {
                const historyClearRes = clearStaleAuthRequirementsInOrderHistory(
                  verifiedActor,
                  {
                    serverVerified: true,
                    ...(useIdb ? { onlyOrderIds: mirrorClearedIds } : {}),
                  }
                );
                if (!historyClearRes.ok) {
                  mirrorWarning = historyClearRes.quotaExceeded
                    ? 'Local order history mirror storage is full. Durable offline records are preserved and will refresh after opening POS.'
                    : historyClearRes.error ||
                      'Local order history mirror could not be refreshed. Durable offline records are preserved and will refresh after opening POS.';
                  console.warn(
                    'Staff login order-history stale-auth clear failed (non-fatal; durable IndexedDB preserved):',
                    mirrorWarning
                  );
                }
              }
            } catch (err) {
              // Non-fatal: StaffPOSWorkspace will re-verify and clear after mount
              mirrorWarning =
                err instanceof Error && err.message
                  ? `Local order history mirror refresh encountered an error (${err.message}). POS will rehydrate records after opening.`
                  : 'Local order history mirror could not be refreshed. POS will rehydrate records after opening.';
              console.warn(
                'Staff login post-auth mirror sync threw (non-fatal; durable IndexedDB preserved):',
                err
              );
            }
            if (mirrorWarning) {
              setMirrorWarningState({
                contextKey: submitContextKey,
                message: mirrorWarning,
              });
            }
          }
          setSuccessState({
            contextKey: submitContextKey,
            message: 'PIN verified! Opening Staff POS Terminal...',
          });
          router.replace(staffRedirectTarget || '/staff');
        } else {
          isSubmittingRef.current = false;
          setFormError(result.error || 'Invalid employee code or PIN.');
        }
      } catch {
        isSubmittingRef.current = false;
        setFormError('An unexpected network error occurred. Please try again.');
      }
    });
  };

  const isOwner = mode === 'owner';

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col justify-center items-center px-4 py-8 sm:py-12 select-none relative">
      {/* Theme Switcher */}
      <div className="absolute top-4 right-4 sm:top-6 sm:right-6">
        <ThemeToggle />
      </div>

      {/* Top Branding */}
      <div className="mb-6 flex flex-col items-center">
        <BrandLogo size="lg" showTagline={true} href="/" />
      </div>

      {/* Login Card */}
      <Card className="w-full max-w-md bg-card rounded-2xl border-border/90 shadow-md p-6 sm:p-8 flex flex-col relative overflow-hidden gap-0">
        <div
          className={`absolute top-0 right-0 w-24 h-24 rounded-bl-full pointer-events-none transition-colors ${isOwner ? 'bg-foreground/5' : 'bg-primary/10 dark:bg-primary/15'
            }`}
        />

        {/* Mode Switcher */}
        <div
          role="tablist"
          aria-label="Login Mode"
          className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-elevated border border-border mb-6"
        >
          <button
            type="button"
            role="tab"
            aria-selected={!isOwner}
            onClick={() => handleSwitchMode('staff')}
            disabled={isPending || Boolean(successMessage)}
            className={`h-9 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-60 ${!isOwner
              ? 'bg-primary text-primary-foreground shadow-xs'
              : 'text-foreground/80 hover:text-foreground'
              }`}
          >
            <Store className="w-3.5 h-3.5" />
            <span>Staff Login</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={isOwner}
            onClick={() => handleSwitchMode('owner')}
            disabled={isPending || Boolean(successMessage)}
            className={`h-9 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-60 ${isOwner
              ? 'bg-foreground text-background dark:bg-elevated dark:text-foreground dark:border dark:border-border shadow-xs'
              : 'text-foreground/80 hover:text-foreground'
              }`}
          >
            <Lock className="w-3.5 h-3.5" />
            <span>Owner Login</span>
          </button>
        </div>

        {/* Header */}
        <div className="flex items-center justify-between mb-4">
          <div
            className={`w-11 h-11 rounded-xl flex items-center justify-center shadow-xs transition-colors ${isOwner
              ? 'bg-foreground text-background dark:bg-elevated dark:text-foreground dark:border dark:border-border'
              : 'bg-primary text-primary-foreground'
              }`}
          >
            {isOwner ? (
              <Lock className="w-5 h-5" />
            ) : (
              <KeyRound className="w-5 h-5" />
            )}
          </div>
          <StatusBadge
            label={isOwner ? 'Back Office' : 'Counter Terminal'}
            variant="brand"
          />
        </div>

        <div>
          <h1 className="text-2xl font-black text-foreground tracking-tight">
            {isOwner ? 'Owner Portal Login' : 'Staff POS Login'}
          </h1>
          <p className="text-xs text-muted-foreground mt-1.5 leading-relaxed">
            {isOwner
              ? 'Enter your owner credentials to access store oversight, menu governance, and revenue analytics.'
              : 'Sign in with your assigned employee code and personal PIN to open the counter billing terminal.'}
          </p>
        </div>

        {/* Error Alert Box */}
        {activeError && (
          <Alert variant="destructive" role="alert" className="mt-5 rounded-xl">
            <AlertCircle className="size-4 shrink-0" />
            <AlertDescription className="text-xs font-medium leading-relaxed">
              {activeError}
            </AlertDescription>
          </Alert>
        )}

        {/* Success Alert Box */}
        {successMessage && (
          <div
            role="status"
            className="mt-5 p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-200 text-xs flex items-center gap-2.5"
          >
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div className="font-semibold">{successMessage}</div>
          </div>
        )}

        {/* Recoverable Order-History Mirror Warning (non-blocking; preserves successful login) */}
        {mirrorWarningMessage && (
          <div
            role="status"
            aria-label="Order history mirror warning"
            className="mt-3 p-3 rounded-xl bg-amber-50 dark:bg-amber-950/45 border border-amber-200 dark:border-amber-700/70 text-amber-900 dark:text-amber-200 text-xs flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="flex-1 font-medium leading-relaxed">
              {mirrorWarningMessage}
            </div>
          </div>
        )}

        {isOwner ? (
          <form
            aria-label="Owner Login Form"
            onSubmit={handleOwnerSubmit}
            className="mt-5 space-y-4"
          >
            <div>
              <label
                htmlFor="owner-email"
                className="block text-xs font-bold text-foreground mb-1.5"
              >
                Owner Email Address <span className="text-brand">*</span>
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="owner-email"
                  name="email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="owner@everytimecreamery.com"
                  value={email}
                  disabled={isPending || Boolean(successMessage)}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    clearErrors();
                  }}
                  className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-border bg-card text-xs sm:text-sm font-medium text-foreground placeholder:text-muted-foreground/70 focus:outline-none focus:ring-2 focus:ring-ring/30 focus:border-primary transition-all disabled:opacity-60"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="owner-password"
                className="block text-xs font-bold text-foreground mb-1.5"
              >
                Password <span className="text-brand">*</span>
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="owner-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  placeholder="••••••••••••"
                  value={password}
                  disabled={isPending || Boolean(successMessage)}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    clearErrors();
                  }}
                  className="w-full pl-10 pr-11 py-2.5 rounded-xl border border-border bg-card text-xs sm:text-sm font-medium text-foreground placeholder:text-muted-foreground/70 focus:outline-none focus:ring-2 focus:ring-ring/30 focus:border-primary transition-all disabled:opacity-60"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  disabled={isPending || Boolean(successMessage)}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors p-1 cursor-pointer disabled:opacity-50"
                >
                  {showPassword ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            <div className="pt-2">
              <Button
                type="submit"
                disabled={isPending || Boolean(successMessage)}
                className="w-full h-11 rounded-xl bg-foreground text-background hover:bg-foreground/90 dark:bg-elevated dark:text-foreground dark:border dark:border-border dark:hover:bg-muted font-bold text-xs sm:text-sm flex items-center justify-center gap-2 shadow-xs cursor-pointer"
              >
                {isPending ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Verifying Credentials...</span>
                  </>
                ) : successMessage ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    <span>Redirecting...</span>
                  </>
                ) : (
                  <>
                    <span>Sign In as Owner</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </Button>
            </div>
          </form>
        ) : (
          <form
            aria-label="Staff Login Form"
            onSubmit={handleStaffSubmit}
            className="mt-5 space-y-4"
          >
            <div>
              <label
                htmlFor="staff-employee-code"
                className="block text-xs font-bold text-foreground mb-1.5"
              >
                Employee Code <span className="text-brand">*</span>
              </label>
              <div className="relative">
                <UserCheck className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="staff-employee-code"
                  name="employeeCode"
                  type="text"
                  required
                  autoComplete="username"
                  autoCapitalize="characters"
                  placeholder="e.g. C01"
                  maxLength={20}
                  value={employeeCode}
                  disabled={isPending || Boolean(successMessage)}
                  onChange={(e) => {
                    setEmployeeCode(e.target.value.toUpperCase());
                    clearErrors();
                  }}
                  className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-border bg-card text-xs sm:text-sm font-bold uppercase tracking-wider text-foreground placeholder:text-muted-foreground/70 placeholder:font-normal placeholder:normal-case placeholder:tracking-normal focus:outline-none focus:ring-2 focus:ring-ring/30 focus:border-primary transition-all disabled:opacity-60"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="staff-pin"
                className="block text-xs font-bold text-foreground mb-1.5"
              >
                Personal PIN (4–8 digits) <span className="text-brand">*</span>
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="staff-pin"
                  name="pin"
                  type={showPin ? 'text' : 'password'}
                  inputMode="numeric"
                  pattern="[0-9]*"
                  required
                  autoComplete="current-password"
                  placeholder="••••"
                  maxLength={8}
                  value={pin}
                  disabled={isPending || Boolean(successMessage)}
                  onChange={(e) => {
                    const digitsOnly = e.target.value.replace(/\D/g, '').slice(0, 8);
                    setPin(digitsOnly);
                    clearErrors();
                  }}
                  className="w-full pl-10 pr-11 py-2.5 rounded-xl border border-border bg-card text-xs sm:text-sm font-bold tracking-[0.35em] text-foreground placeholder:text-muted-foreground/70 placeholder:tracking-normal focus:outline-none focus:ring-2 focus:ring-ring/30 focus:border-primary transition-all disabled:opacity-60"
                />
                <button
                  type="button"
                  onClick={() => setShowPin(!showPin)}
                  aria-label={showPin ? 'Hide PIN' : 'Show PIN'}
                  disabled={isPending || Boolean(successMessage)}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors p-1 cursor-pointer disabled:opacity-50"
                >
                  {showPin ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            <div className="pt-2">
              <Button
                type="submit"
                disabled={isPending || Boolean(successMessage)}
                className="w-full h-11 rounded-xl bg-primary text-primary-foreground hover:bg-primary-hover font-bold text-xs sm:text-sm flex items-center justify-center gap-2 shadow-xs cursor-pointer"
              >
                {isPending ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Verifying PIN...</span>
                  </>
                ) : successMessage ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-emerald-200" />
                    <span>Opening Terminal...</span>
                  </>
                ) : (
                  <>
                    <span>Sign In to POS</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </Button>
            </div>
          </form>
        )}

        {/* Footer / Portal Links */}
        <div className="mt-6 pt-5 border-t border-border flex flex-col gap-3">
          {isOwner ? (
            <Link
              href="/staff"
              prefetch={false}
              className="flex items-center justify-between w-full px-3.5 py-2.5 rounded-xl bg-elevated border border-border text-xs font-semibold text-foreground hover:bg-elevated hover:border-primary/40 transition-colors"
            >
              <span className="flex items-center gap-2">
                <Store className="w-3.5 h-3.5 text-brand" />
                Staff Member? Go to Counter POS
              </span>
              <ArrowRight className="w-3.5 h-3.5 text-muted-foreground" />
            </Link>
          ) : (
            <button
              type="button"
              onClick={() => handleSwitchMode('owner')}
              className="flex items-center justify-between w-full px-3.5 py-2.5 rounded-xl bg-elevated border border-border text-xs font-semibold text-foreground hover:bg-elevated hover:border-foreground/30 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 text-foreground" />
                Store Owner? Sign in to Back Office
              </span>
              <ArrowRight className="w-3.5 h-3.5 text-muted-foreground" />
            </button>
          )}

          <div className="flex items-center justify-center gap-1.5 text-[11px] text-muted-foreground pt-1">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            <span>
              {isOwner
                ? 'Secure Cookie-Based Session • Supabase SSR'
                : 'Server-Verified PIN Session • HttpOnly Cookie'}
            </span>
          </div>
        </div>
      </Card>
    </div>
  );
}
