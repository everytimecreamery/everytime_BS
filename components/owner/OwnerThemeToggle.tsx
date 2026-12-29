'use client';

import React from 'react';
import { Moon, Sun } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useOwnerTheme } from '@/components/owner/OwnerThemeProvider';

interface OwnerThemeToggleProps {
  className?: string;
}

export function OwnerThemeToggle({ className = '' }: OwnerThemeToggleProps) {
  const { theme, toggleTheme } = useOwnerTheme();
  const isDark = theme === 'dark';
  const ariaLabel = isDark ? 'Switch to light mode' : 'Switch to dark mode';

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      onClick={toggleTheme}
      aria-label={ariaLabel}
      aria-pressed={isDark}
      title={ariaLabel}
      data-owner-theme-toggle="true"
      data-current-theme={theme}
      className={`rounded-lg border border-border/70 text-foreground hover:bg-elevated active:scale-95 transition-all duration-150 cursor-pointer ${className}`}
    >
      {isDark ? (
        <Sun
          className="size-4 text-amber-400 transition-transform duration-150"
          aria-hidden="true"
          data-theme-icon="sun"
        />
      ) : (
        <Moon
          className="size-4 text-foreground transition-transform duration-150"
          aria-hidden="true"
          data-theme-icon="moon"
        />
      )}
    </Button>
  );
}
