import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';
import {
  DatePicker,
  parseBusinessDateToLocalDate,
  formatLocalDateToBusinessDate,
} from '@/components/ui/date-picker';
import { StatusBadge } from '@/components/shared/StatusBadge';
import {
  FadeInSection,
  SubtleCardEntrance,
  CartItemEntrance,
} from '@/components/shared/MotionPrimitives';

describe('Phase 8A Stage 2 — Creamery Design System & Shared UI Foundation', () => {
  it('defines the approved Creamery light palette while preserving Owner dark tokens and 80mm thermal print isolation', () => {
    const css = fs.readFileSync(
      path.join(process.cwd(), 'app/globals.css'),
      'utf-8'
    );

    // Approved creamery tokens
    expect(css).toContain('--background: #FAF6EE;');
    expect(css).toContain('--primary: #7A1C32;');
    expect(css).toContain('--foreground: #241915;');
    expect(css).toContain('--surface-elevated: #F3ECE0;');

    // Reduced-motion support
    expect(css).toContain('prefers-reduced-motion: reduce');

    // Preserved 80mm thermal print CSS
    expect(css).toContain('@media print');
    expect(css).toContain('.receipt-print-area');
    expect(css).toContain('size: 80mm auto;');
  });

  it('round-trips IST YYYY-MM-DD business dates without timezone shift', () => {
    const sample = '2026-12-29';
    const local = parseBusinessDateToLocalDate(sample);
    expect(local).toBeInstanceOf(Date);
    expect(formatLocalDateToBusinessDate(local!)).toBe(sample);

    // Rejects invalid calendar dates
    expect(parseBusinessDateToLocalDate('2026-02-30')).toBeUndefined();
    expect(parseBusinessDateToLocalDate('not-a-date')).toBeUndefined();
    expect(parseBusinessDateToLocalDate('')).toBeUndefined();
  });

  it('renders DatePicker, supports Today (IST) selection and clearing', () => {
    const onChange = vi.fn();
    render(
      <DatePicker
        value="2026-12-25"
        onChange={onChange}
        todayDate="2026-12-29"
        allowClear
        ariaLabel="Business Date"
      />
    );

    const trigger = screen.getByRole('button', { name: 'Business Date' });
    expect(trigger).toHaveAttribute('data-value', '2026-12-25');
    expect(trigger.textContent).toMatch(/25.*Dec.*2026/i);

    fireEvent.click(trigger);

    const todayBtn = screen.getByRole('button', { name: 'Today (IST)' });
    fireEvent.click(todayBtn);
    expect(onChange).toHaveBeenCalledWith('2026-12-29');

    // Re-open and clear
    fireEvent.click(trigger);
    const clearBtn = screen.getByRole('button', { name: /Clear/i });
    fireEvent.click(clearBtn);
    expect(onChange).toHaveBeenCalledWith('');
  });

  it('renders core shadcn base-nova primitives and shared StatusBadge cleanly', () => {
    render(
      <Card>
        <CardHeader>
          <CardTitle>Creamery Primitives</CardTitle>
        </CardHeader>
        <CardContent>
          <Button size="touch">Charge Order</Button>
          <Badge variant="brand">Burgundy</Badge>
          <Badge variant="success">Synced</Badge>
          <StatusBadge label="Owner Portal" variant="brand" />
          <Switch aria-label="Toggle setting" />
          <Progress value={60} aria-label="Sync progress" />
          <Spinner aria-label="Loading" />
          <Alert>
            <AlertTitle>Notice</AlertTitle>
            <AlertDescription>Offline safe</AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    );

    expect(screen.getByRole('button', { name: 'Charge Order' })).toHaveClass('h-11');
    expect(screen.getByText('Burgundy')).toHaveAttribute('data-slot', 'badge');
    expect(screen.getByText('Owner Portal')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Toggle setting' })).toBeInTheDocument();
    expect(screen.getByText('Offline safe')).toBeInTheDocument();
  });

  it('renders MotionPrimitives cleanly and respects prefers-reduced-motion', () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const { container } = render(
        <FadeInSection>
          <SubtleCardEntrance index={1}>
            <CartItemEntrance>
              <span>Reduced Motion Safe Content</span>
            </CartItemEntrance>
          </SubtleCardEntrance>
        </FadeInSection>
      );

      expect(screen.getByText('Reduced Motion Safe Content')).toBeInTheDocument();
      // Under reduced motion, plain <div> wrappers render without inline transform styles
      expect(container.querySelector('[style*="transform"]')).toBeNull();
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        value: originalMatchMedia,
      });
    }
  });
});
