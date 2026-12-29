'use client';

import React from 'react';
import { useFormStatus } from 'react-dom';
import Link from 'next/link';
import { BrandLogo } from '@/components/shared/BrandLogo';
import { StatusBadge } from '@/components/shared/StatusBadge';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { OWNER_NAV_ITEMS } from '@/lib/constants';
import { logoutOwnerAction } from '@/app/owner/login/actions';
import {
  LayoutDashboard,
  Receipt,
  BarChart3,
  IceCream,
  Users,
  Settings,
  Store,
  ExternalLink,
  LogOut,
  Loader2,
  Clock,
} from 'lucide-react';

const ICON_MAP = {
  LayoutDashboard,
  Clock,
  Receipt,
  BarChart3,
  IceCream,
  Users,
  Settings,
};

interface OwnerSidebarProps {
  currentSection: string;
  onSelectSection: (sectionId: string) => void;
  userEmail?: string | null;
  ownerName?: string | null;
}

function getInitials(name?: string | null, email?: string | null): string {
  const source = (name || email || 'SO').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

function OwnerSignOutButton() {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      variant="outline"
      disabled={pending}
      aria-disabled={pending}
      aria-label="Sign out of Owner Portal"
      className="w-full h-9 justify-center gap-2 rounded-xl bg-card border-border text-xs font-semibold text-destructive hover:bg-destructive/10 hover:text-destructive hover:border-destructive/30 transition-colors cursor-pointer"
    >
      {pending ? (
        <Loader2 className="size-3.5 animate-spin" />
      ) : (
        <LogOut className="size-3.5" />
      )}
      <span>{pending ? 'Signing Out...' : 'Sign Out'}</span>
    </Button>
  );
}

export function OwnerSidebar({
  currentSection,
  onSelectSection,
  userEmail,
  ownerName,
}: OwnerSidebarProps) {
  return (
    <aside className="w-full lg:w-[272px] bg-sidebar border-b lg:border-b-0 lg:border-r border-sidebar-border flex flex-col shrink-0 lg:sticky lg:top-0 lg:h-screen">
      {/* Brand Header */}
      <div className="px-5 py-5 border-b border-sidebar-border flex flex-col gap-3">
        <BrandLogo size="md" href="/" />
        <div className="flex items-center justify-between">
          <StatusBadge label="Owner Portal" variant="brand" />
          <span className="text-[11px] text-muted-foreground font-medium tracking-wide">
            Back Office
          </span>
        </div>
      </div>

      {/* Nav List */}
      <nav
        aria-label="Owner Back Office Navigation"
        className="flex-1 px-3 py-4 space-y-1 overflow-y-auto"
      >
        <div className="px-3 pb-2 text-[10px] font-bold uppercase tracking-[0.12em] text-muted-foreground">
          Management Modules
        </div>

        {OWNER_NAV_ITEMS.map((item) => {
          const IconComponent =
            ICON_MAP[item.iconName as keyof typeof ICON_MAP] || LayoutDashboard;
          const isActive = currentSection === item.id;

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectSection(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`group relative w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-semibold transition-all duration-150 text-left select-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring ${
                isActive
                  ? 'bg-sidebar-primary text-sidebar-primary-foreground shadow-sm'
                  : 'text-sidebar-foreground hover:bg-sidebar-accent hover:text-brand'
              }`}
            >
              <IconComponent
                className={`size-4 shrink-0 transition-colors ${
                  isActive
                    ? 'text-sidebar-primary-foreground'
                    : 'text-muted-foreground group-hover:text-brand'
                }`}
              />
              <span className="flex-1 truncate">{item.label}</span>
              {isActive && (
                <span
                  className="size-1.5 rounded-full bg-sidebar-primary-foreground/90 shrink-0"
                  aria-hidden="true"
                />
              )}
            </button>
          );
        })}
      </nav>

      {/* Footer / User Profile & POS Switcher */}
      <div className="p-4 border-t border-sidebar-border bg-subtle/60 space-y-2.5">
        {/* Active Owner Profile Info */}
        {(ownerName || userEmail) && (
          <div className="flex items-center gap-2.5 px-3 py-2.5 bg-card rounded-xl border border-border/80 shadow-2xs text-xs">
            <Avatar className="size-8 border border-border shrink-0">
              <AvatarFallback className="bg-primary/10 text-brand text-[11px] font-bold">
                {getInitials(ownerName, userEmail)}
              </AvatarFallback>
            </Avatar>
            <div className="min-w-0 flex-1">
              <p className="font-bold text-foreground truncate text-xs">
                {ownerName || 'Store Owner'}
              </p>
              {userEmail && (
                <p className="text-[10px] text-muted-foreground truncate">
                  {userEmail}
                </p>
              )}
            </div>
          </div>
        )}

        {/* Switch to Staff Terminal */}
        <Link
          href="/staff"
          prefetch={false}
          className="flex items-center justify-between w-full h-9 px-3.5 rounded-xl bg-card border border-border text-xs font-semibold text-foreground hover:bg-elevated hover:border-primary/35 transition-colors shadow-2xs"
        >
          <span className="flex items-center gap-2">
            <Store className="size-3.5 text-brand" />
            Switch to Staff POS
          </span>
          <ExternalLink className="size-3 text-muted-foreground" />
        </Link>

        {/* Sign Out Button */}
        <form action={logoutOwnerAction}>
          <OwnerSignOutButton />
        </form>

        <Separator className="my-1 opacity-60" />

        <div className="px-1 text-[10px] text-muted-foreground leading-tight text-center tracking-wide">
          Everytime Creamery · Point of Sale
        </div>
      </div>
    </aside>
  );
}
