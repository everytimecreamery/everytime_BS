import React from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from 'cn';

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
  const badgeVariant =
    variant === 'brand'
      ? 'brand'
      : variant === 'subtle'
        ? 'subtle'
        : 'outline';

  return (
    <Badge
      variant={badgeVariant}
      className={cn(
        'h-auto gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium shadow-2xs tracking-wide',
        variant === 'neutral' && 'bg-card text-foreground border-border',
        className
      )}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-brand shrink-0" aria-hidden="true" />
      {label}
    </Badge>
  );
}

