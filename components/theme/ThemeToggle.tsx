'use client';

import React from 'react';
import { Moon, Sun } from 'lucide-react';
import { useTheme } from '@/components/theme/ThemeProvider';

interface ThemeToggleProps {
  className?: string;
  compact?: boolean;
}

export function ThemeToggle({
  className = '',
  compact = false,
}: ThemeToggleProps) {
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === 'dark';
  const currentLabel = isDark ? 'Dark' : 'Light';
  const nextLabel = isDark ? 'Light' : 'Dark';

  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={`Current theme: ${currentLabel}. Switch to ${nextLabel} theme`}
      aria-pressed={isDark}
      title={`Theme: ${currentLabel} — Click to switch to ${nextLabel}`}
      data-theme-toggle="true"
      data-current-theme={theme}
      className={`h-9 px-3 rounded-xl bg-elevated hover:bg-muted border border-border text-foreground text-xs font-bold inline-flex items-center gap-1.5 transition-colors shadow-2xs cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-95 shrink-0 ${className}`}
    >
      {isDark ? (
        <Moon
          className="w-3.5 h-3.5 text-amber-400 shrink-0"
          aria-hidden="true"
        />
      ) : (
        <Sun
          className="w-3.5 h-3.5 text-amber-600 shrink-0"
          aria-hidden="true"
        />
      )}
      <span className={compact ? 'hidden sm:inline' : ''}>
        {currentLabel}
      </span>
    </button>
  );
}
