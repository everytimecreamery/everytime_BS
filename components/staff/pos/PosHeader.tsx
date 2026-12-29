'use client';

import React from 'react';
import { useFormStatus } from 'react-dom';
import { BrandLogo } from '@/components/shared/BrandLogo';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { ThemeToggle } from '@/components/theme/ThemeToggle';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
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
    <Button
      type="submit"
      variant="outline"
      disabled={pending}
      aria-disabled={pending}
      aria-label="Sign out of Staff POS"
      title="Sign Out"
      className="h-10 px-3 rounded-xl bg-card hover:bg-destructive/10 border-border hover:border-destructive/40 text-destructive text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
    >
      {pending ? (
        <Loader2 className="size-3.5 animate-spin" />
      ) : (
        <LogOut className="size-3.5" />
      )}
      <span className="hidden md:inline">
        {pending ? 'Signing Out...' : 'Sign Out'}
      </span>
    </Button>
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
      <header className="min-h-14 py-1.5 bg-card border-b border-border px-3 sm:px-5 flex items-center justify-between gap-2 sm:gap-3 shadow-2xs shrink-0 select-none">
        {/* 1. Left: Brand & Terminal Identification */}
        <div className="flex items-center gap-2.5 min-w-0 shrink-0">
              <BrandLogo size="sm" showTagline={false} href="" className="whitespace-nowrap" />
              <div className="hidden xl:block h-5 w-px bg-border shrink-0" />
              {/* Status badge stays visible at xl (1280px); verbose terminal+staff text is 2xl+
                  so Sign Out never overflows at 1280px tablet/laptop landscape. */}
              <div className="hidden xl:flex items-center gap-2 min-w-0">
                <StatusBadge label="Staff Counter Terminal" variant="brand" className="whitespace-nowrap" />
                <span className="hidden 2xl:inline text-xs text-muted-foreground font-semibold truncate">
                  Terminal #{terminalNumber} · {staffName}
                </span>
              </div>
          </div>

            {/* 2. Center: Active Order Indicator & Status */}
            <div className="flex items-center gap-2 shrink-0">
              <div
                role="status"
                aria-label={`Active Order ${activeOrderToken} ${statusConfig.label}`}
                className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-elevated border border-border/90 shadow-2xs whitespace-nowrap"
              >
                <span className="hidden sm:inline text-[11px] font-bold text-muted-foreground uppercase tracking-wider">
                  ACTIVE ORDER —
                </span>
                <span className="font-mono text-xs sm:text-sm font-black text-foreground tracking-tight">
                  {activeOrderToken}
                </span>
                <Badge
                  variant={activeOrderStatus === 'COMPLETED' ? 'success' : 'warning'}
                  className={`h-5 px-2 text-[10px] font-black uppercase ${statusConfig.classes}`}
                >
                  <span className={`size-1.5 rounded-full ${statusConfig.dotClass}`} />
                  <span>{statusConfig.label}</span>
                </Badge>
              </div>
            </div>

              {/* 3. Right: New Order, Order History, Theme Toggle, Sign Out */}
              <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
                <Button
                  type="button"
                  onClick={onNewOrder}
                  aria-label="+ New Order"
                  className="h-10 px-4 rounded-xl bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-black tracking-wide flex items-center gap-1.5 shadow-xs ring-1 ring-primary/20 cursor-pointer active:scale-[0.98] shrink-0"
                >
                  <Plus className="size-4 stroke-[2.75]" aria-hidden="true" />
                  <span>New Order</span>
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  onClick={onOpenOrderHistory}
                  aria-label="Order History"
                  className="h-10 px-3.5 rounded-xl bg-card hover:bg-elevated border-border hover:border-primary/40 text-foreground text-xs font-bold flex items-center gap-1.5 shadow-2xs cursor-pointer active:scale-[0.98] shrink-0"
                >
                  <History className="size-4 text-brand" />
                  <span className="hidden sm:inline">Order History</span>
                  <span className="sm:hidden">History</span>
                </Button>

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
