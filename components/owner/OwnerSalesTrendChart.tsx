'use client';

import React from 'react';
import { formatPaise } from '@/lib/pos/calculations';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { BarChart3 } from 'lucide-react';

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
    <Card className="rounded-2xl border-border/90 shadow-xs py-0">
      <figure aria-label={`${title} chart`}>
        <CardHeader className="px-5 pt-5 pb-3 border-b border-border/70 flex flex-row flex-wrap items-center justify-between gap-2">
          <figcaption className="flex flex-wrap items-center justify-between gap-2 w-full">
            <div>
              <CardTitle className="text-sm font-bold text-foreground">{title}</CardTitle>
              {caption && (
                <CardDescription className="text-[11px] mt-0.5">{caption}</CardDescription>
              )}
            </div>
            <div className="flex items-center gap-2 text-[11px] font-semibold text-muted-foreground bg-elevated px-2.5 py-1 rounded-full border border-border/80">
              <span
                className="inline-block size-2.5 rounded-xs bg-primary"
                aria-hidden="true"
              />
              Finalized net sales (INR, incl. GST)
            </div>
          </figcaption>
        </CardHeader>

        <CardContent className="p-5">
          {!hasData ? (
            <div className="py-10 text-center text-xs text-muted-foreground flex flex-col items-center gap-2">
              <div className="size-10 rounded-full bg-elevated border border-border flex items-center justify-center text-brand">
                <BarChart3 className="size-4" />
              </div>
              <span>{emptyMessage}</span>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto pb-1">
                <div
                  className="flex items-end gap-2 h-48 min-w-full px-1 pt-2 border-b border-border/70"
                  role="img"
                  aria-label={`${title}: ${safePoints.length} period(s), total ${formatPaise(totalPaise)}`}
                >
                  {safePoints.map((point, index) => {
                    const value = Number.isFinite(point.valuePaise)
                      ? Math.max(0, point.valuePaise)
                      : 0;
                    const heightPercent =
                      maxPaise > 0 ? Math.max(3, Math.round((value * 100) / maxPaise)) : 0;
                    const showLabel =
                      safePoints.length <= 14 ||
                      index === 0 ||
                      index === safePoints.length - 1 ||
                      index % Math.ceil(safePoints.length / 10) === 0;

                    return (
                      <div
                        key={`${point.label}-${index}`}
                        className="flex-1 min-w-[12px] flex flex-col items-center justify-end h-full gap-1.5 group"
                      >
                        <div
                          className="w-full max-w-[40px] rounded-t-md bg-primary/85 group-hover:bg-primary transition-all shadow-2xs"
                          style={{ height: `${heightPercent}%` }}
                          title={`${point.label}: ${formatPaise(value)}`}
                          aria-hidden="true"
                        />
                        <span className="text-[10px] font-medium text-muted-foreground whitespace-nowrap tabular-nums">
                          {showLabel ? point.label : ''}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <details className="mt-3">
                <summary className="text-[11px] font-semibold text-muted-foreground hover:text-foreground cursor-pointer select-none">
                  View chart data table
                </summary>
                <div className="mt-2.5 overflow-x-auto rounded-xl border border-border">
                  <Table className="text-xs">
                    <TableHeader className="bg-elevated/80">
                      <TableRow className="border-border hover:bg-transparent">
                        <TableHead className="px-3 py-2 font-bold text-muted-foreground">Period</TableHead>
                        <TableHead className="px-3 py-2 text-right font-bold text-muted-foreground">
                          Finalized Net Sales
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody className="divide-y divide-border/50">
                      {safePoints.map((point, index) => (
                        <TableRow key={`${point.label}-table-${index}`} className="border-border/50">
                          <TableCell className="px-3 py-2 text-foreground">{point.label}</TableCell>
                          <TableCell className="px-3 py-2 text-right tabular-nums font-semibold text-foreground">
                            {formatPaise(
                              Number.isFinite(point.valuePaise) ? point.valuePaise : 0
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </details>
            </>
          )}
        </CardContent>
      </figure>
    </Card>
  );
}
