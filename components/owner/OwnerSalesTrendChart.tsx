'use client';

import React from 'react';
import { formatPaise } from '@/lib/pos/calculations';

export interface SalesTrendPoint {
  label: string;
  valuePaise: number;
}

interface OwnerSalesTrendChartProps {
  title: string;
  caption?: string;
  points: SalesTrendPoint[];
  emptyMessage?: string;
}

/**
 * Lightweight, dependency-free bar chart for finalized net sales trends.
 * Values are integer paise formatted to INR only at presentation.
 */
export function OwnerSalesTrendChart({
  title,
  caption,
  points,
  emptyMessage = 'No finalized sales recorded in this period.',
}: OwnerSalesTrendChartProps) {
  const safePoints = Array.isArray(points) ? points : [];
  const hasData = safePoints.length > 0;
  const maxPaise = safePoints.reduce(
    (max, point) => Math.max(max, Number.isFinite(point.valuePaise) ? point.valuePaise : 0),
    0
  );
  const totalPaise = safePoints.reduce(
    (sum, point) => sum + (Number.isFinite(point.valuePaise) ? point.valuePaise : 0),
    0
  );

  return (
    <figure
      className="bg-card rounded-xl border border-border p-4 shadow-xs"
      aria-label={`${title} chart`}
    >
      <figcaption className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div>
          <div className="text-sm font-bold text-foreground">{title}</div>
          {caption && (
            <div className="text-[11px] text-muted-foreground mt-0.5">{caption}</div>
          )}
        </div>
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground">
          <span
            className="inline-block w-2.5 h-2.5 rounded-sm bg-primary"
            aria-hidden="true"
          />
          Finalized net sales (INR, incl. GST)
        </div>
      </figcaption>

      {!hasData ? (
        <div className="py-10 text-center text-xs text-muted-foreground">
          {emptyMessage}
        </div>
      ) : (
        <>
          <div className="overflow-x-auto pb-1">
            <div
              className="flex items-end gap-1.5 h-44 min-w-full"
              role="img"
              aria-label={`${title}: ${safePoints.length} period(s), total ${formatPaise(totalPaise)}`}
            >
              {safePoints.map((point, index) => {
                const value = Number.isFinite(point.valuePaise)
                  ? Math.max(0, point.valuePaise)
                  : 0;
                const heightPercent =
                  maxPaise > 0 ? Math.max(2, Math.round((value * 100) / maxPaise)) : 0;
                const showLabel =
                  safePoints.length <= 14 ||
                  index === 0 ||
                  index === safePoints.length - 1 ||
                  index % Math.ceil(safePoints.length / 10) === 0;

                return (
                  <div
                    key={`${point.label}-${index}`}
                    className="flex-1 min-w-[10px] flex flex-col items-center justify-end h-full gap-1"
                  >
                    <div
                      className="w-full max-w-[42px] rounded-t bg-primary/85 hover:bg-primary transition-colors"
                      style={{ height: `${heightPercent}%` }}
                      title={`${point.label}: ${formatPaise(value)}`}
                      aria-hidden="true"
                    />
                    <span className="text-[9px] text-muted-foreground whitespace-nowrap">
                      {showLabel ? point.label : ''}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <details className="mt-2">
            <summary className="text-[11px] font-semibold text-muted-foreground cursor-pointer select-none">
              View chart data table
            </summary>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-elevated text-muted-foreground font-bold border-b border-border">
                  <tr>
                    <th className="p-2">Period</th>
                    <th className="p-2 text-right">Finalized Net Sales</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {safePoints.map((point, index) => (
                    <tr key={`${point.label}-table-${index}`}>
                      <td className="p-2 text-foreground">{point.label}</td>
                      <td className="p-2 text-right tabular-nums text-foreground">
                        {formatPaise(
                          Number.isFinite(point.valuePaise) ? point.valuePaise : 0
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </figure>
  );
}
