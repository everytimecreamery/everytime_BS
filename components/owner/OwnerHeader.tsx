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
    <header className="bg-card border-b border-border px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs">
      <div>
        <h1 className="text-xl font-bold text-foreground tracking-tight">{title}</h1>
        <p className="text-xs text-muted-foreground mt-0.5">{description}</p>
      </div>

      <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
        <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-elevated border border-border text-xs text-foreground">
          <Calendar className="w-3.5 h-3.5 text-brand" />
          <span className="font-medium">{today}</span>
        </div>

        <div className="hidden md:flex items-center gap-2 px-3 py-1.5 rounded-lg bg-elevated border border-border text-xs text-foreground">
          <Store className="w-3.5 h-3.5 text-brand" />
          <span className="font-medium">Main Store Outlet</span>
        </div>

        <StatusBadge label="Everytime Creamery" variant="neutral" />

        <OwnerThemeToggle />
      </div>
    </header>
  );
}
