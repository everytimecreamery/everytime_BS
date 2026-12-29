'use client';

import React, { useSyncExternalStore } from 'react';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { OwnerThemeToggle } from '@/components/owner/OwnerThemeToggle';
import { Calendar, Store } from 'lucide-react';

interface OwnerHeaderProps {
  title: string;
  description: string;
}

function subscribeDate() {
  return () => { };
}

function getDateSnapshot() {
  return new Intl.DateTimeFormat('en-IN', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date());
}

function getServerSnapshot() {
  return 'Today';
}

export function OwnerHeader({ title, description }: OwnerHeaderProps) {
  const today = useSyncExternalStore(subscribeDate, getDateSnapshot, getServerSnapshot);

  return (
    <header className="sticky top-0 z-30 bg-card/95 backdrop-blur-sm border-b border-border px-4 sm:px-6 lg:px-8 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs">
      <div className="min-w-0">
        <h1 className="text-xl sm:text-2xl font-bold text-foreground tracking-tight truncate">
          {title}
        </h1>
        <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1">
          {description}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 sm:gap-2.5 shrink-0">
        <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-elevated border border-border/80 text-xs text-foreground shadow-2xs">
          <Calendar className="size-3.5 text-brand shrink-0" />
          <span className="font-semibold tabular-nums">{today}</span>
        </div>

        <div className="hidden md:flex items-center gap-2 px-3 py-1.5 rounded-xl bg-elevated border border-border/80 text-xs text-foreground shadow-2xs">
          <Store className="size-3.5 text-brand shrink-0" />
          <span className="font-semibold">Main Store Outlet</span>
        </div>

        <StatusBadge label="Everytime Creamery" variant="neutral" />

        <OwnerThemeToggle />
      </div>
    </header>
  );
}
