'use client';

import React from 'react';
import { useFormStatus } from 'react-dom';
import { BrandLogo } from '@/components/shared/BrandLogo';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { ThemeToggle } from '@/components/theme/ThemeToggle';
import { OrderStatus } from '@/lib/pos/order';
import { logoutStaffAction } from '@/app/owner/login/actions';
import { StaffPinSignOutButton } from './StaffPinSignOutButton';
import { Plus, History, LogOut, Loader2 } from 'lucide-react';

interface PosHeaderProps {
  activeOrderToken: string;
  activeOrderStatus: OrderStatus;
  onNewOrder: () => void;
  onOpenOrderHistory?: () => void;
  staffName?: string;
  terminalNumber?: string;
  /**
   * Auth type of the current POS actor. Staff PIN sessions use the client
   * sign-out that clears cached continuity only after atomic logout success;
   * Supabase sessions keep the server-action sign-out.
   */
  staffAuthType?: 'staff_pin' | 'supabase';
}

function StaffSignOutButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      aria-disabled={pending}
      aria-label="Sign out of Staff POS"
      title="Sign Out"
      className="h-9 px-3 rounded-xl bg-card hover:bg-red-50 dark:hover:bg-red-950/50 border border-border hover:border-red-200 dark:hover:border-red-800/70 text-red-700 dark:text-red-400 text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
    >
      {pending ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
      ) : (
        <LogOut className="w-3.5 h-3.5" />
      )}
      <span className="hidden md:inline">
        {pending ? 'Signing Out...' : 'Sign Out'}
      </span>
    </button>
  );
}

export function PosHeader({
  activeOrderToken,
  activeOrderStatus,
  onNewOrder,
  onOpenOrderHistory,
  staffName = 'Counter Staff',
  terminalNumber = '01',
  staffAuthType = 'supabase',
}: PosHeaderProps) {
  // Status visual badge styling (Only Processing and Completed)
  const statusConfig = {
    PROCESSING: {
      label: 'PROCESSING',
      classes: 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700/70',
      dotClass: 'bg-amber-500',
    },
    COMPLETED: {
      label: 'COMPLETED',
      classes: 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-300 dark:border-emerald-800/70',
      dotClass: 'bg-emerald-500',
    },
  }[activeOrderStatus] || {
    label: 'PROCESSING',
    classes: 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700/70',
    dotClass: 'bg-amber-500',
  };

  return (
      <header className="h-13 sm:h-14 bg-card border-b border-border px-3 sm:px-5 flex items-center justify-between gap-2 sm:gap-4 shadow-2xs shrink-0 select-none">
        {/* 1. Left: Brand & Terminal Identification */}
        <div className="flex items-center gap-3">
              <BrandLogo size="md" href="" />
              <div className="hidden xl:block h-5 w-px bg-border" />
              {/* Terminal identity is xl+ only: at the iPad 7 landscape width (1080px)
                  it pushed the remaining header controls past the right edge. */}
              <div className="hidden xl:flex items-center gap-2">
                <StatusBadge label="Staff Counter Terminal" variant="brand" />
                <span className="text-xs text-muted-foreground font-semibold">
                  Terminal #{terminalNumber} · {staffName}
                </span>
              </div>
          </div>

            {/* 2. Center: Active Order Indicator & Status */}
            <div className="flex items-center gap-2">
              <div
                role="status"
                aria-label={`Active Order ${activeOrderToken} ${statusConfig.label}`}
                className="flex items-center gap-2 px-3 py-1 rounded-xl bg-elevated border border-border"
              >
                <span className="hidden sm:inline text-xs font-bold text-muted-foreground uppercase tracking-wider">
                  ACTIVE ORDER —
                </span>
                <span className="text-xs sm:text-sm font-black text-foreground tracking-tight">
                  {activeOrderToken}
                </span>
                <span
                  className={`inline-flex items-center gap-1.5 text-[10px] font-black uppercase px-2 py-0.5 rounded-md border ${statusConfig.classes}`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${statusConfig.dotClass}`} />
                  <span>{statusConfig.label}</span>
                </span>
              </div>
            </div>

              {/* 3. Right: New Order, Order History, Theme Toggle, Sign Out */}
              <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={onNewOrder}
                  aria-label="+ New Order"
                  className="h-9 px-3.5 rounded-xl bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-black tracking-wide flex items-center gap-1.5 transition-all shadow-xs cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-95 shrink-0"
                >
                  <Plus className="w-4 h-4 stroke-[3]" />
                  <span>+ New Order</span>
                </button>

                <button
                  type="button"
                  onClick={onOpenOrderHistory}
                  aria-label="Order History"
                  className="h-9 px-3 rounded-xl bg-card hover:bg-elevated border border-border hover:border-primary/50 text-foreground text-xs font-bold flex items-center gap-1.5 transition-all shadow-2xs cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-95 shrink-0"
                >
                  <History className="w-4 h-4 text-brand" />
                  <span className="hidden sm:inline">Order History</span>
                  <span className="sm:hidden">History</span>
                </button>

                <ThemeToggle compact />

                <div className="hidden sm:block h-5 w-px bg-border" aria-hidden="true" />

                {staffAuthType === 'staff_pin' ? (
                  <StaffPinSignOutButton />
                ) : (
                  <form action={logoutStaffAction}>
                    <StaffSignOutButton />
                  </form>
                )}
              </div>
            </header>
            );
}
