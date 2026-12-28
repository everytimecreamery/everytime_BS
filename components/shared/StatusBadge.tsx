import React from 'react';

interface StatusBadgeProps {
  label: string;
  variant?: 'brand' | 'neutral' | 'subtle';
  className?: string;
}

export function StatusBadge({
  label,
  variant = 'neutral',
  className = '',
}: StatusBadgeProps) {
  const variantStyles = {
    brand: 'bg-primary/10 dark:bg-primary/20 text-brand border-primary/25 dark:border-primary/40',
    neutral: 'bg-card text-foreground border-border',
    subtle: 'bg-elevated text-muted-foreground border-border',
  }[variant];

  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border shadow-xs tracking-wide ${variantStyles} ${className}`}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-brand" aria-hidden="true" />
      {label}
    </span>
  );
}

