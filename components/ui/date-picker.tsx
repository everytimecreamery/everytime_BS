'use client';

import * as React from 'react';
import { Calendar as CalendarIcon, X } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  formatBusinessDateLabel,
  resolveBusinessDate,
} from '@/lib/business-day';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses a `YYYY-MM-DD` IST business-date string into a local noon Date for
 * react-day-picker so browser timezone offsets never shift the calendar day.
 */
export function parseBusinessDateToLocalDate(
  dateStr?: string | null
): Date | undefined {
  if (!dateStr || !ISO_DATE_RE.test(dateStr)) {
    return undefined;
  }
  const [y, m, d] = dateStr.split('-').map((part) => parseInt(part, 10));
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    return undefined;
  }
  const dt = new Date(y, m - 1, d, 12, 0, 0, 0);
  if (
    dt.getFullYear() !== y ||
    dt.getMonth() !== m - 1 ||
    dt.getDate() !== d
  ) {
    return undefined;
  }
  return dt;
}

/**
 * Formats a react-day-picker Date back to a strict `YYYY-MM-DD` calendar string
 * without UTC conversion.
 */
export function formatLocalDateToBusinessDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export interface DatePickerProps {
  /** Selected business date in `YYYY-MM-DD` format (IST) or empty string. */
  value: string;
  /** Invoked with a `YYYY-MM-DD` string (or empty string when cleared). */
  onChange: (nextDate: string) => void;
  /** Optional minimum selectable `YYYY-MM-DD` date (inclusive). */
  minDate?: string;
  /** Optional maximum selectable `YYYY-MM-DD` date (inclusive). */
  maxDate?: string;
  /** Placeholder shown when value is empty. */
  placeholder?: string;
  /** Allow clearing the selected date back to empty string. */
  allowClear?: boolean;
  /** Show a quick "Today (IST)" shortcut inside the popover footer. */
  showTodayAction?: boolean;
  /** Override for today's IST business date (primarily for deterministic tests). */
  todayDate?: string;
  id?: string;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
  align?: 'start' | 'center' | 'end';
}

export function DatePicker({
  value,
  onChange,
  minDate,
  maxDate,
  placeholder = 'Select date',
  allowClear = false,
  showTodayAction = true,
  todayDate,
  id,
  ariaLabel,
  disabled = false,
  className,
  align = 'start',
}: DatePickerProps) {
  const [open, setOpen] = React.useState(false);

  const selectedDate = React.useMemo(
    () => parseBusinessDateToLocalDate(value),
    [value]
  );
  const minLocalDate = React.useMemo(
    () => parseBusinessDateToLocalDate(minDate),
    [minDate]
  );
  const maxLocalDate = React.useMemo(
    () => parseBusinessDateToLocalDate(maxDate),
    [maxDate]
  );

  const disabledMatchers = React.useMemo(() => {
    const matchers: Array<{ before: Date } | { after: Date }> = [];
    if (minLocalDate) {
      matchers.push({ before: minLocalDate });
    }
    if (maxLocalDate) {
      matchers.push({ after: maxLocalDate });
    }
    return matchers.length > 0 ? matchers : undefined;
  }, [minLocalDate, maxLocalDate]);

  const handleSelect = (next: Date | undefined) => {
    if (!next) {
      if (allowClear) {
        onChange('');
        setOpen(false);
      }
      return;
    }
    onChange(formatLocalDateToBusinessDate(next));
    setOpen(false);
  };

  const handleSelectToday = () => {
    const resolvedToday = todayDate || resolveBusinessDate();
    if (minDate && resolvedToday < minDate) return;
    if (maxDate && resolvedToday > maxDate) return;
    onChange(resolvedToday);
    setOpen(false);
  };

  const displayLabel =
    value && ISO_DATE_RE.test(value)
      ? formatBusinessDateLabel(value)
      : placeholder;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            id={id}
            type="button"
            variant="outline"
            disabled={disabled}
            aria-label={ariaLabel}
            data-slot="date-picker-trigger"
            data-value={value || ''}
            className={cn(
              'h-9 justify-start gap-2 rounded-lg border-border bg-card px-3 text-left text-xs font-semibold text-foreground shadow-2xs hover:bg-elevated',
              !value && 'text-muted-foreground font-normal',
              className
            )}
          />
        }
      >
        <CalendarIcon className="size-3.5 shrink-0 text-brand" aria-hidden="true" />
        <span className="truncate tabular-nums">{displayLabel}</span>
      </PopoverTrigger>

      <PopoverContent
        align={align}
        className="w-auto p-0 bg-popover border border-border rounded-xl shadow-lg"
      >
        <Calendar
          mode="single"
          selected={selectedDate}
          defaultMonth={selectedDate ?? parseBusinessDateToLocalDate(todayDate || resolveBusinessDate())}
          onSelect={handleSelect}
          disabled={disabledMatchers}
        />

        {(showTodayAction || (allowClear && Boolean(value))) && (
          <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2 bg-elevated/60 rounded-b-xl">
            {showTodayAction ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleSelectToday}
                className="text-brand hover:text-brand hover:bg-primary/10 font-semibold cursor-pointer"
              >
                Today (IST)
              </Button>
            ) : (
              <span />
            )}

            {allowClear && value && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  onChange('');
                  setOpen(false);
                }}
                className="text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <X className="size-3" />
                <span>Clear</span>
              </Button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
