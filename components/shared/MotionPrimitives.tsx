'use client';

import React from 'react';
import { motion, useReducedMotion } from 'motion/react';

const SUBTLE_EASE = [0.22, 1, 0.36, 1] as const;

interface FadeInSectionProps {
  children: React.ReactNode;
  className?: string;
}

/**
 * Lightweight 180ms section entrance for Owner Portal navigation and report tabs.
 * Renders immediately with zero transform when `prefers-reduced-motion` is enabled.
 */
export function FadeInSection({ children, className }: FadeInSectionProps) {
  const prefersReducedMotion = useReducedMotion();

  if (prefersReducedMotion) {
    return <div className={className}>{children}</div>;
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: SUBTLE_EASE }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

interface SubtleCardEntranceProps {
  children: React.ReactNode;
  index?: number;
  className?: string;
}

/**
 * Subtle 180ms KPI card entrance with capped micro-stagger (<= 90ms).
 * Never animates or delays financial values.
 */
export function SubtleCardEntrance({
  children,
  index = 0,
  className,
}: SubtleCardEntranceProps) {
  const prefersReducedMotion = useReducedMotion();

  if (prefersReducedMotion) {
    return <div className={className}>{children}</div>;
  }

  const delay = Math.min(index * 0.03, 0.09);

  return (
    <motion.div
      initial={{ opacity: 0, y: 5 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, delay, ease: SUBTLE_EASE }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

interface CartItemEntranceProps {
  children: React.ReactNode;
  className?: string;
}

/**
 * Instant-feel 140ms mount confirmation for individual Staff POS cart lines.
 * Zero exit delay so removals and checkout stay immediate.
 */
export function CartItemEntrance({
  children,
  className,
}: CartItemEntranceProps) {
  const prefersReducedMotion = useReducedMotion();

  if (prefersReducedMotion) {
    return <div className={className}>{children}</div>;
  }

  return (
    <motion.div
      initial={{ opacity: 0, x: 6 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.14, ease: SUBTLE_EASE }}
      className={className}
    >
      {children}
    </motion.div>
  );
}
