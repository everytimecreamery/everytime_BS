'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getOwnerSalesReportAction } from '@/app/actions/reports';
import type { OwnerSalesReportPayload } from '@/lib/reporting/types';
import { formatBusinessDateLabel } from '@/lib/business-day';
import { formatPaise } from '@/lib/pos/calculations';
import {
  buildDailySeries,
  buildMonthlyGroups,
  buildWeeklyGroups,
  calculateContributionBasisPoints,
  countDaysInRangeInclusive,
  formatBasisPointsAsPercent,
  formatShortBusinessDate,
  isValidBusinessDateString,
  resolveRangePreset,
  sumPeriodGroups,
  type ReportGranularity,
  type ReportRangePreset,
  type SalesPeriodGroup,
} from '@/lib/reporting/aggregate';
import { OwnerDailyClosureView } from './OwnerDailyClosureView';
import { OwnerSalesTrendChart } from './OwnerSalesTrendChart';
import { FadeInSection } from '@/components/shared/MotionPrimitives';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { DatePicker } from '@/components/ui/date-picker';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  AlertCircle,
  Banknote,
  BarChart3,
  Calendar,
  CheckCircle2,
  CreditCard,
  FileSpreadsheet,
  Info,
  Layers,
  Package,
  QrCode,
  Receipt,
  RefreshCw,
  TrendingUp,
} from 'lucide-react';

interface OwnerReportsViewProps {
  storeId?: string | null;
}

const REPORT_TABS = [
  { id: 'daily', label: 'Daily Sales' },
  { id: 'trends', label: 'Sales Trends' },
  { id: 'products', label: 'Product Performance' },
  { id: 'categories', label: 'Category Performance' },
  { id: 'payments', label: 'Payment Summary' },
  { id: 'gst', label: 'GST Summary' },
  { id: 'closure', label: 'Daily Closure & Z-Report' },
] as const;

type ReportTabId = (typeof REPORT_TABS)[number]['id'];

const RANGE_PRESETS: Array<{ id: ReportRangePreset; label: string }> = [
  { id: 'this_week', label: 'This Week' },
  { id: 'last_7_days', label: 'Last 7 Days' },
  { id: 'this_month', label: 'This Month' },
  { id: 'last_30_days', label: 'Last 30 Days' },
];

function MetricCard({
  label,
  value,
  hint,
  icon,
}: {
  label: string;
  value: string;
  hint?: string;
  icon?: React.ReactNode;
}) {
  return (
    <Card className="rounded-2xl border-border/90 shadow-xs hover:shadow-sm transition-shadow py-0">
      <CardContent className="p-5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
            {label}
          </span>
          {icon && (
            <span className="size-8 rounded-xl bg-elevated border border-border/70 flex items-center justify-center text-brand shrink-0">
              {icon}
            </span>
          )}
        </div>
        <div className="text-xl sm:text-2xl font-black text-foreground tabular-nums tracking-tight mt-2.5">
          {value}
        </div>
        {hint && <div className="text-[11px] text-muted-foreground mt-1">{hint}</div>}
      </CardContent>
    </Card>
  );
}

function ReportLoadingSkeleton() {
  return (
    <div
      className="space-y-4"
      aria-label="Loading sales report"
      role="status"
      aria-live="polite"
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {[0, 1, 2, 3].map((index) => (
          <Card key={index} className="rounded-2xl border-border/90 shadow-xs py-0">
            <CardContent className="p-5 space-y-3">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-7 w-32" />
              <Skeleton className="h-2.5 w-20" />
            </CardContent>
          </Card>
        ))}
      </div>
      <Card className="rounded-2xl border-border/90 shadow-xs py-0">
        <CardContent className="p-5 space-y-3">
          <Skeleton className="h-3.5 w-40" />
          <Skeleton className="h-44 w-full rounded-xl" />
        </CardContent>
      </Card>
    </div>
  );
}

function ReportErrorState({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <Alert variant="destructive" role="alert" className="rounded-2xl flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        <AlertCircle className="size-4 shrink-0" />
        <AlertDescription className="text-xs">
          Unable to load report: {message}
        </AlertDescription>
      </div>
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={onRetry}
        className="h-7 px-3 rounded-lg border-destructive/40 bg-card text-[11px] font-bold text-destructive hover:bg-destructive/10 cursor-pointer"
      >
        Retry
      </Button>
    </Alert>
  );
}

function InfoNote({ children }: { children: React.ReactNode }) {
  return (
    <div className="p-3.5 rounded-xl bg-elevated/70 border border-border/80 text-[11px] text-muted-foreground flex items-start gap-2.5 leading-relaxed">
      <Info className="size-3.5 text-brand shrink-0 mt-0.5" />
      <div>{children}</div>
    </div>
  );
}

function SectionCard({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="rounded-2xl border-border/90 shadow-xs py-0">
      <section>
        <CardHeader className="px-5 pt-5 pb-3 border-b border-border/70">
          <CardTitle className="text-sm font-bold text-foreground">{title}</CardTitle>
          {description && (
            <CardDescription className="text-[11px]">{description}</CardDescription>
          )}
        </CardHeader>
        <CardContent className="p-5 space-y-3">{children}</CardContent>
      </section>
    </Card>
  );
}

function EmptyPeriodState({ message }: { message: string }) {
  return (
    <Empty className="py-10 px-4 rounded-2xl border border-dashed border-border bg-elevated/40">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FileSpreadsheet className="size-5 text-brand" />
        </EmptyMedia>
        <EmptyTitle className="text-xs font-bold text-foreground">{message}</EmptyTitle>
        <EmptyDescription className="text-[11px]">
          Only finalized, server-confirmed orders are counted. Pending and rejected
          offline orders stay excluded until Owner approval.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function PendingOfflineNotice({ report }: { report: OwnerSalesReportPayload }) {
  const pending = report.pending_offline_review;
  if (!pending || (pending.pending_count <= 0 && pending.rejected_count <= 0)) {
    return null;
  }
  return (
    <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200 text-[11px] font-semibold">
      Excluded from finalized sales:
      {pending.pending_count > 0 && (
        <span className="ml-1">
          {pending.pending_count} pending offline order
          {pending.pending_count === 1 ? '' : 's'} worth{' '}
          {formatPaise(pending.pending_total_paise)}
        </span>
      )}
      {pending.pending_count > 0 && pending.rejected_count > 0 && <span> · </span>}
      {pending.rejected_count > 0 && (
        <span>
          {pending.rejected_count} rejected offline order
          {pending.rejected_count === 1 ? '' : 's'} worth{' '}
          {formatPaise(pending.rejected_total_paise)}
        </span>
      )}
    </div>
  );
}

// -----------------------------------------------------------------------------
// DAILY SALES
// -----------------------------------------------------------------------------
function DailySalesPanel({ report }: { report: OwnerSalesReportPayload }) {
  const sales = report.finalized_sales;
  const isSingleDay = report.start_date === report.end_date;
  const isEmpty = sales.order_count === 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-bold text-foreground flex items-center gap-2">
          <Calendar className="w-4 h-4 text-brand" />
          <span>
            {isSingleDay
              ? `Daily Sales — ${formatBusinessDateLabel(report.start_date)}`
              : `Daily Sales — ${formatBusinessDateLabel(report.start_date)} to ${formatBusinessDateLabel(report.end_date)}`}
          </span>
        </div>
        <span className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">
          Business date (IST) · Finalized orders only
        </span>
      </div>

      <PendingOfflineNotice report={report} />

      {isEmpty ? (
        <EmptyPeriodState
          message={
            isSingleDay
              ? `No finalized sales recorded for ${formatBusinessDateLabel(report.start_date)}.`
              : 'No finalized sales recorded in this date range.'
          }
        />
      ) : null}

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <MetricCard
          label="Total Finalized Sales"
          value={formatPaise(sales.net_sales_paise)}
          hint="Net sales = taxable value + GST"
          icon={<TrendingUp className="w-3.5 h-3.5" />}
        />
        <MetricCard
          label="Finalized Orders"
          value={String(sales.order_count)}
          hint="Server-confirmed completed orders"
          icon={<Receipt className="w-3.5 h-3.5" />}
        />
        <MetricCard
          label="Average Order Value"
          value={formatPaise(sales.average_order_value_paise)}
          hint="Integer half-up rounding"
          icon={<CreditCard className="w-3.5 h-3.5" />}
        />
        <MetricCard
          label="Total Discounts"
          value={formatPaise(sales.discount_paise)}
          hint="Order-level discounts on finalized orders"
          icon={<Banknote className="w-3.5 h-3.5" />}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <MetricCard
          label="Gross Sales"
          value={formatPaise(sales.gross_sales_paise)}
          hint="Order subtotal before discount and GST"
        />
        <MetricCard
          label="Taxable Value"
          value={formatPaise(sales.taxable_sales_paise)}
          hint="Gross sales minus discounts"
        />
        <MetricCard
          label="CGST"
          value={formatPaise(sales.cgst_paise)}
          hint="Server-calculated central GST"
        />
        <MetricCard
          label="SGST"
          value={formatPaise(sales.sgst_paise)}
          hint="Server-calculated state GST"
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <MetricCard
          label="Total GST"
          value={formatPaise(sales.tax_paise)}
          hint="CGST + SGST from persisted order tax fields"
        />
        <MetricCard
          label="Net Sales"
          value={formatPaise(sales.net_sales_paise)}
          hint="Taxable value + total GST"
        />
      </div>

      <InfoNote>
        Accounting used by the existing system: Gross Sales is the sum of finalized
        order subtotals (product price including add-ons, before discount and GST).
        Discounts are subtracted to give Taxable Value. GST is calculated by the
        server at checkout on the discounted taxable value. Net Sales is the amount
        charged on finalized orders (Taxable Value + GST). Amounts are stored as
        integer paise and aggregated in PostgreSQL.
      </InfoNote>
    </div>
  );
}

// -----------------------------------------------------------------------------
// WEEKLY & MONTHLY TRENDS
// -----------------------------------------------------------------------------
function GroupTable({
  groups,
  emptyMessage,
}: {
  groups: SalesPeriodGroup[];
  emptyMessage: string;
}) {
  if (groups.length === 0) {
    return <div className="text-xs text-muted-foreground py-4">{emptyMessage}</div>;
  }

  const totals = sumPeriodGroups(groups);

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead className="bg-elevated text-muted-foreground font-bold border-b border-border">
          <tr>
            <th className="p-2">Period</th>
            <th className="p-2 text-right">Orders</th>
            <th className="p-2 text-right">Gross Sales</th>
            <th className="p-2 text-right">Discounts</th>
            <th className="p-2 text-right">Taxable</th>
            <th className="p-2 text-right">GST</th>
            <th className="p-2 text-right">Net Sales</th>
            <th className="p-2 text-right">Avg Order</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {groups.map((group) => (
            <tr key={group.period_key} className="hover:bg-elevated/40">
              <td className="p-2 font-semibold text-foreground">{group.period_label}</td>
              <td className="p-2 text-right tabular-nums">{group.order_count}</td>
              <td className="p-2 text-right tabular-nums">
                {formatPaise(group.gross_sales_paise)}
              </td>
              <td className="p-2 text-right tabular-nums text-amber-700 dark:text-amber-300">
                {formatPaise(group.discount_paise)}
              </td>
              <td className="p-2 text-right tabular-nums">
                {formatPaise(group.taxable_sales_paise)}
              </td>
              <td className="p-2 text-right tabular-nums">
                {formatPaise(group.tax_paise)}
              </td>
              <td className="p-2 text-right tabular-nums font-bold text-foreground">
                {formatPaise(group.net_sales_paise)}
              </td>
              <td className="p-2 text-right tabular-nums">
                {formatPaise(group.average_order_value_paise)}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-border font-bold text-foreground bg-elevated/50">
            <td className="p-2">Total</td>
            <td className="p-2 text-right tabular-nums">{totals.order_count}</td>
            <td className="p-2 text-right tabular-nums">
              {formatPaise(totals.gross_sales_paise)}
            </td>
            <td className="p-2 text-right tabular-nums">
              {formatPaise(totals.discount_paise)}
            </td>
            <td className="p-2 text-right tabular-nums">
              {formatPaise(totals.taxable_sales_paise)}
            </td>
            <td className="p-2 text-right tabular-nums">{formatPaise(totals.tax_paise)}</td>
            <td className="p-2 text-right tabular-nums">
              {formatPaise(totals.net_sales_paise)}
            </td>
            <td className="p-2 text-right tabular-nums">
              {formatPaise(totals.average_order_value_paise)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function SalesTrendsPanel({ report }: { report: OwnerSalesReportPayload }) {
  const [granularity, setGranularity] = useState<ReportGranularity>('week');
  const dailySeries = useMemo(
    () => buildDailySeries(report.daily_breakdown),
    [report.daily_breakdown]
  );
  const weeklyGroups = useMemo(
    () => buildWeeklyGroups(report.daily_breakdown),
    [report.daily_breakdown]
  );
  const monthlyGroups = useMemo(
    () => buildMonthlyGroups(report.daily_breakdown),
    [report.daily_breakdown]
  );
  const activeGroups = granularity === 'week' ? weeklyGroups : monthlyGroups;
  const groupedTotals = useMemo(() => sumPeriodGroups(activeGroups), [activeGroups]);

  const sales = report.finalized_sales;
  const reconciles =
    groupedTotals.order_count === sales.order_count &&
    groupedTotals.gross_sales_paise === sales.gross_sales_paise &&
    groupedTotals.discount_paise === sales.discount_paise &&
    groupedTotals.tax_paise === sales.tax_paise &&
    groupedTotals.net_sales_paise === sales.net_sales_paise;

  const chartPoints = useMemo(
    () =>
      dailySeries.map((day) => ({
        label: formatShortBusinessDate(day.business_date).slice(0, 6),
        valuePaise: day.net_sales_paise,
      })),
    [dailySeries]
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-bold text-foreground flex items-center gap-2">
          <BarChart3 className="w-4 h-4 text-brand" />
          <span>
            Sales Trends — {formatBusinessDateLabel(report.start_date)} to{' '}
            {formatBusinessDateLabel(report.end_date)}
          </span>
        </div>
        <div className="flex items-center gap-1 bg-card border border-border rounded-lg p-0.5">
          {(['week', 'month'] as ReportGranularity[]).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => setGranularity(mode)}
              aria-pressed={granularity === mode}
              className={`h-7 px-3 rounded-md text-[11px] font-bold cursor-pointer transition-colors ${
                granularity === mode
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:bg-elevated hover:text-foreground'
              }`}
            >
              {mode === 'week' ? 'Weekly' : 'Monthly'}
            </button>
          ))}
        </div>
      </div>

      <PendingOfflineNotice report={report} />

      {sales.order_count === 0 ? (
        <EmptyPeriodState message="No finalized sales recorded in this date range." />
      ) : null}

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <MetricCard
          label="Total Finalized Sales"
          value={formatPaise(sales.net_sales_paise)}
          hint="Selected period net sales"
          icon={<TrendingUp className="w-3.5 h-3.5" />}
        />
        <MetricCard
          label="Finalized Orders"
          value={String(sales.order_count)}
          hint="Completed orders in period"
          icon={<Receipt className="w-3.5 h-3.5" />}
        />
        <MetricCard
          label="Average Order Value"
          value={formatPaise(sales.average_order_value_paise)}
          hint="Period net sales ÷ orders"
          icon={<CreditCard className="w-3.5 h-3.5" />}
        />
        <MetricCard
          label="Total Discounts"
          value={formatPaise(sales.discount_paise)}
          hint={`GST ${formatPaise(sales.tax_paise)}`}
          icon={<Banknote className="w-3.5 h-3.5" />}
        />
      </div>

      <OwnerSalesTrendChart
        title="Daily Finalized Net Sales Trend"
        caption="Business dates in Asia/Kolkata (IST)"
        points={chartPoints}
      />

      <SectionCard
        title={granularity === 'week' ? 'Weekly Breakdown (Monday – Sunday)' : 'Monthly Breakdown'}
        description="Grouped from the same daily finalized sales breakdown shown above."
      >
        <div
          className={`p-2.5 rounded-lg border text-[11px] font-semibold flex items-center gap-2 ${
            reconciles
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
              : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200'
          }`}
          role="status"
        >
          {reconciles ? (
            <>
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>
                {granularity === 'week' ? 'Weekly' : 'Monthly'} totals reconcile
                exactly with the period totals.
              </span>
            </>
          ) : (
            <>
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>
                Grouped totals do not match period totals. Do not treat these
                figures as reconciled.
              </span>
            </>
          )}
        </div>
        <GroupTable
          groups={activeGroups}
          emptyMessage="No finalized sales to group in this period."
        />
      </SectionCard>

      <SectionCard
        title="Daily Breakdown"
        description="Per business date finalized sales and collected payment methods."
      >
        {dailySeries.length === 0 ? (
          <div className="text-xs text-muted-foreground py-3">
            No finalized sales days in this period.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-elevated text-muted-foreground font-bold border-b border-border">
                <tr>
                  <th className="p-2">Business Date</th>
                  <th className="p-2 text-right">Orders</th>
                  <th className="p-2 text-right">Gross</th>
                  <th className="p-2 text-right">Discounts</th>
                  <th className="p-2 text-right">GST</th>
                  <th className="p-2 text-right">Net Sales</th>
                  <th className="p-2 text-right">Cash</th>
                  <th className="p-2 text-right">UPI</th>
                  <th className="p-2 text-right">Card</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {[...dailySeries].reverse().map((day) => (
                  <tr key={day.business_date} className="hover:bg-elevated/40">
                    <td className="p-2 font-semibold text-foreground">
                      {formatBusinessDateLabel(day.business_date)}
                    </td>
                    <td className="p-2 text-right tabular-nums">{day.order_count}</td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(day.gross_sales_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(day.discount_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(day.tax_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums font-bold">
                      {formatPaise(day.net_sales_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(day.cash_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(day.upi_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(day.card_paise)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
    </div>
  );
}

// -----------------------------------------------------------------------------
// PRODUCT PERFORMANCE
// -----------------------------------------------------------------------------
function ProductPerformancePanel({ report }: { report: OwnerSalesReportPayload }) {
  const rows = Array.isArray(report.product_performance) ? report.product_performance : [];
  const totals = report.product_performance_totals;
  const denominator = totals?.discounted_sales_paise ?? 0;
  const reconciles =
    Boolean(totals) &&
    totals.gross_sales_paise === report.finalized_sales.gross_sales_paise &&
    totals.allocated_discount_paise === report.finalized_sales.discount_paise &&
    totals.discounted_sales_paise === report.finalized_sales.taxable_sales_paise;

  return (
    <div className="space-y-4">
      <div className="text-sm font-bold text-foreground flex items-center gap-2">
        <Package className="w-4 h-4 text-brand" />
        <span>
          Product Performance — {formatBusinessDateLabel(report.start_date)} to{' '}
          {formatBusinessDateLabel(report.end_date)}
        </span>
      </div>

      <PendingOfflineNotice report={report} />

      {rows.length === 0 ? (
        <EmptyPeriodState message="No finalized product sales recorded in this date range." />
      ) : (
        <SectionCard
          title="Sales by Product"
          description="Historical product names and prices come from finalized order items, not the current catalog."
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-elevated text-muted-foreground font-bold border-b border-border">
                <tr>
                  <th className="p-2">Product</th>
                  <th className="p-2 text-right">Qty Sold</th>
                  <th className="p-2 text-right">Gross Item Sales</th>
                  <th className="p-2 text-right">Discount Allocated</th>
                  <th className="p-2 text-right">Discounted Sales</th>
                  <th className="p-2 text-right">Contribution</th>
                  <th className="p-2 text-right">Orders</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {rows.map((row, index) => (
                  <tr
                    key={`${row.menu_item_id ?? 'legacy'}-${row.product_name}-${index}`}
                    className="hover:bg-elevated/40"
                  >
                    <td className="p-2 font-semibold text-foreground">{row.product_name}</td>
                    <td className="p-2 text-right tabular-nums">{row.quantity_sold}</td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(row.gross_sales_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums text-amber-700 dark:text-amber-300">
                      {formatPaise(row.allocated_discount_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums font-bold text-foreground">
                      {formatPaise(row.discounted_sales_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums">
                      {formatBasisPointsAsPercent(
                        calculateContributionBasisPoints(row.discounted_sales_paise, denominator)
                      )}
                    </td>
                    <td className="p-2 text-right tabular-nums">{row.order_count}</td>
                  </tr>
                ))}
              </tbody>
              {totals && (
                <tfoot>
                  <tr className="border-t-2 border-border font-bold text-foreground bg-elevated/50">
                    <td className="p-2">Total</td>
                    <td className="p-2 text-right tabular-nums">{totals.quantity_sold}</td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(totals.gross_sales_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(totals.allocated_discount_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums">
                      {formatPaise(totals.discounted_sales_paise)}
                    </td>
                    <td className="p-2 text-right tabular-nums">100.00%</td>
                    <td className="p-2" />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>

          {totals && (
            <div
              role="status"
              className={`p-2.5 rounded-lg border text-[11px] font-semibold flex items-center gap-2 ${
                reconciles
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
                  : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200'
              }`}
            >
              {reconciles ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Product discounted sales reconcile with finalized taxable sales
                    ({formatPaise(totals.discounted_sales_paise)}).
                  </span>
                </>
              ) : (
                <>
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Product totals differ from finalized order totals (product
                    discounted sales {formatPaise(totals.discounted_sales_paise)} vs
                    order taxable sales {formatPaise(report.finalized_sales.taxable_sales_paise)}).
                  </span>
                </>
              )}
            </div>
          )}
        </SectionCard>
      )}

      <InfoNote>
        Product values are pre-tax (GST is shown in the GST Summary). Order-level
        discounts are distributed across each order&apos;s line items in proportion to
        line totals using integer paise, with any rounding remainder assigned to one
        line so product discounts sum to the order discount. Variants and add-ons are
        included in each product&apos;s line totals from historical order items, so
        revenue is not multiplied by extra joins. Contribution % uses discounted
        product sales divided by total discounted product sales.
      </InfoNote>
    </div>
  );
}

// -----------------------------------------------------------------------------
// CATEGORY PERFORMANCE (LIMITATION)
// -----------------------------------------------------------------------------
function CategoryPerformancePanel({ report }: { report: OwnerSalesReportPayload }) {
  return (
    <div className="space-y-4">
      <div className="text-sm font-bold text-foreground flex items-center gap-2">
        <Layers className="w-4 h-4 text-brand" />
        <span>Category Performance</span>
      </div>
      <SectionCard title="Category attribution is not available for historical sales">
        <div className="p-4 rounded-xl bg-elevated/70 border border-border text-xs text-foreground leading-relaxed space-y-2">
          <p className="font-semibold">Unavailable — not inferred from the current catalog</p>
          <p className="text-muted-foreground">
            {report.category_performance?.reason ||
              'Historical order items do not store the product category at the time of sale.'}
          </p>
          <p className="text-muted-foreground">
            Finalized order items store the product name, variant, add-on and price
            at the time of sale, but they do not store a category snapshot. Renaming
            a product or moving it to another category today would silently rewrite
            history if category sales were derived from the current menu catalog.
            For that reason, this report does not show category totals.
          </p>
        </div>
      </SectionCard>
    </div>
  );
}

// -----------------------------------------------------------------------------
// PAYMENT SUMMARY
// -----------------------------------------------------------------------------
function PaymentMethodCard({
  label,
  amountPaise,
  count,
  icon,
  tone,
}: {
  label: string;
  amountPaise: number;
  count: number;
  icon: React.ReactNode;
  tone: string;
}) {
  return (
    <div className="bg-card p-4 rounded-xl border border-border shadow-xs flex items-center justify-between gap-3">
      <div>
        <div className="text-xs font-bold text-muted-foreground">{label}</div>
        <div className="text-xl font-black text-foreground tabular-nums mt-1">
          {formatPaise(amountPaise)}
        </div>
        <div className="text-[11px] text-muted-foreground mt-1">
          {count} payment {count === 1 ? 'record' : 'records'}
        </div>
      </div>
      <div
        className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${tone}`}
      >
        {icon}
      </div>
    </div>
  );
}

function PaymentSummaryPanel({ report }: { report: OwnerSalesReportPayload }) {
  const pay = report.payment_summary;
  const reconciles = pay.collected_minus_net_paise === 0;

  return (
    <div className="space-y-4">
      <div className="text-sm font-bold text-foreground flex items-center gap-2">
        <CreditCard className="w-4 h-4 text-brand" />
        <span>
          Payment Summary — {formatBusinessDateLabel(report.start_date)} to{' '}
          {formatBusinessDateLabel(report.end_date)}
        </span>
      </div>

      <PendingOfflineNotice report={report} />

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <PaymentMethodCard
          label="Cash"
          amountPaise={pay.cash_paise}
          count={pay.cash_payment_count}
          icon={<Banknote className="w-5 h-5" />}
          tone="bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300"
        />
        <PaymentMethodCard
          label="UPI / QR"
          amountPaise={pay.upi_paise}
          count={pay.upi_payment_count}
          icon={<QrCode className="w-5 h-5" />}
          tone="bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300"
        />
        <PaymentMethodCard
          label="Card"
          amountPaise={pay.card_paise}
          count={pay.card_payment_count}
          icon={<CreditCard className="w-5 h-5" />}
          tone="bg-purple-50 dark:bg-purple-950/50 text-purple-700 dark:text-purple-300"
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <MetricCard
          label="Total Confirmed Payments"
          value={formatPaise(pay.total_collected_paise)}
          hint="Persisted payment rows for finalized orders"
        />
        <MetricCard
          label="Payment Transactions"
          value={String(pay.payment_count)}
          hint={`Across ${pay.paid_order_count} finalized order${pay.paid_order_count === 1 ? '' : 's'}`}
        />
        <MetricCard
          label="Split Payment Orders"
          value={String(pay.split_payment_order_count)}
          hint={`Order value ${formatPaise(pay.split_payment_total_paise)}`}
        />
        <MetricCard
          label="Collected − Net Sales"
          value={formatPaise(Math.abs(pay.collected_minus_net_paise))}
          hint={
            reconciles
              ? 'Payment totals equal finalized order totals'
              : pay.collected_minus_net_paise > 0
                ? 'Payments exceed finalized order totals'
                : 'Payments are below finalized order totals'
          }
        />
      </div>

      <div
        role="status"
        className={`p-2.5 rounded-lg border text-[11px] font-semibold flex items-center gap-2 ${
          reconciles
            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
            : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200'
        }`}
      >
        {reconciles ? (
          <>
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>
              Persisted payments reconcile with finalized order totals
              ({formatPaise(report.finalized_sales.net_sales_paise)}).
            </span>
          </>
        ) : (
          <>
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>
              Payment records differ from finalized order totals by{' '}
              {formatPaise(Math.abs(pay.collected_minus_net_paise))}. Check payment
              records before relying on this summary.
            </span>
          </>
        )}
      </div>

      <InfoNote>
        Payment amounts are summed from persisted payment records attached to
        finalized completed orders. Split payments are counted once per payment
        row, and split-order counts are calculated per order, so one order is never
        counted multiple times. Pending, rejected and unconfirmed offline
        transactions are excluded. This is an operational counter summary, not a
        bank or payment-gateway settlement statement. UPI reference numbers are not
        displayed here.
      </InfoNote>
    </div>
  );
}

// -----------------------------------------------------------------------------
// GST SUMMARY
// -----------------------------------------------------------------------------
function GstSummaryPanel({ report }: { report: OwnerSalesReportPayload }) {
  const gst = report.gst_summary;
  const reconciles =
    gst.cgst_paise + gst.sgst_paise === gst.total_gst_paise &&
    gst.taxable_sales_paise + gst.total_gst_paise === gst.net_sales_paise &&
    gst.tax_split_mismatch_count === 0 &&
    gst.order_total_mismatch_count === 0;

  return (
    <div className="space-y-4">
      <div className="text-sm font-bold text-foreground flex items-center gap-2">
        <Receipt className="w-4 h-4 text-brand" />
        <span>
          GST Summary — {formatBusinessDateLabel(report.start_date)} to{' '}
          {formatBusinessDateLabel(report.end_date)}
        </span>
      </div>

      <PendingOfflineNotice report={report} />

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <MetricCard label="Taxable Value" value={formatPaise(gst.taxable_sales_paise)} />
        <MetricCard label="CGST" value={formatPaise(gst.cgst_paise)} />
        <MetricCard label="SGST" value={formatPaise(gst.sgst_paise)} />
        <MetricCard label="Total GST" value={formatPaise(gst.total_gst_paise)} />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <MetricCard
          label="Net Sales (incl. GST)"
          value={formatPaise(gst.net_sales_paise)}
          hint="Taxable value + total GST"
        />
        <MetricCard
          label="Integrity Exceptions"
          value={String(
            gst.tax_split_mismatch_count + gst.order_total_mismatch_count
          )}
          hint="Orders where stored tax split or totals do not add up"
        />
      </div>

      <div
        role="status"
        className={`p-2.5 rounded-lg border text-[11px] font-semibold flex items-center gap-2 ${
          reconciles
            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
            : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200'
        }`}
      >
        {reconciles ? (
          <>
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>
              GST totals reconcile with persisted order records (CGST + SGST equals
              total GST, and taxable value + GST equals net sales).
            </span>
          </>
        ) : (
          <>
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>
              One or more finalized orders have inconsistent stored tax or total
              values. Review integrity exceptions before using this summary.
            </span>
          </>
        )}
      </div>

      <InfoNote>
        GST figures are summed from the server-calculated CGST, SGST and total GST
        fields stored on finalized orders. Historical orders are never recalculated
        with current tax settings, and no GST rate is hardcoded here. This is an
        operational summary of recorded sales tax, not a statutory GST filing or
        compliance report.
      </InfoNote>
    </div>
  );
}

// -----------------------------------------------------------------------------
// ROOT REPORTS VIEW
// -----------------------------------------------------------------------------
export function OwnerReportsView({ storeId }: OwnerReportsViewProps) {
  const [activeTab, setActiveTab] = useState<ReportTabId>('daily');
  // Authoritative current business date resolved by the server (never the browser clock).
  const [serverBusinessDate, setServerBusinessDate] = useState<string | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapNonce, setBootstrapNonce] = useState(0);
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [rangePreset, setRangePreset] = useState<ReportRangePreset | 'custom'>(
    'this_week'
  );
  const [rangeStart, setRangeStart] = useState<string>('');
  const [rangeEnd, setRangeEnd] = useState<string>('');
  const [loadedReport, setLoadedReport] = useState<{
    key: string;
    report: OwnerSalesReportPayload;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [requestError, setRequestError] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestIdRef = useRef(0);
  const loadedKeyRef = useRef<string | null>(null);
  const loadedNonceRef = useRef<number>(-1);

  const needsReport = activeTab !== 'closure';
  const effectiveStart = activeTab === 'daily' ? selectedDate : rangeStart;
  const effectiveEnd = activeTab === 'daily' ? selectedDate : rangeEnd;
  const currentRequestKey = `${effectiveStart}|${effectiveEnd}`;

  const rangeValidationError = useMemo(() => {
    if (!needsReport) return null;
    if (activeTab === 'daily') {
      return isValidBusinessDateString(selectedDate)
        ? null
        : 'Select a valid business date (YYYY-MM-DD).';
    }
    if (!rangeStart || !rangeEnd) {
      return 'Select both a start date and an end date.';
    }
    if (
      !isValidBusinessDateString(rangeStart) ||
      !isValidBusinessDateString(rangeEnd)
    ) {
      return 'Select valid start and end dates (YYYY-MM-DD).';
    }
    if (rangeEnd < rangeStart) {
      return 'End date cannot be earlier than start date.';
    }
    const inclusiveDays = countDaysInRangeInclusive(rangeStart, rangeEnd);
    if (inclusiveDays !== null && inclusiveDays > 367) {
      return 'Reporting date range cannot exceed 366 days between start and end.';
    }
    return null;
  }, [activeTab, needsReport, rangeEnd, rangeStart, selectedDate]);

  // Resolve the authoritative business date from the existing reporting RPC instead
  // of the browser clock. The RPC call without dates also returns the initial daily
  // report for the server-resolved current business date.
  useEffect(() => {
    if (serverBusinessDate) return;

    let cancelled = false;

    void (async () => {
      // Defer state updates out of the synchronous effect body.
      await Promise.resolve();
      if (cancelled) return;

      setLoading(true);
      setBootstrapError(null);

      try {
        const res = await getOwnerSalesReportAction({});
        if (cancelled) return;
        if (!res.success || !res.data) {
          setBootstrapError(res.error || 'Failed to load sales report.');
          return;
        }
        const data = res.data;
        if (!isValidBusinessDateString(String(data.current_business_date || ''))) {
          setBootstrapError('Server did not return a valid current business date.');
          return;
        }
        const today = data.current_business_date;
        const week = resolveRangePreset('this_week', today);
        const key = `${data.start_date}|${data.end_date}`;
        loadedKeyRef.current = key;
        loadedNonceRef.current = 0;
        setServerBusinessDate(today);
        setSelectedDate(today);
        setRangeStart(week.startDate);
        setRangeEnd(week.endDate);
        setLoadedReport({ key, report: data });
      } catch (err: unknown) {
        if (!cancelled) {
          setBootstrapError(
            err instanceof Error ? err.message : 'Failed to load sales report.'
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [serverBusinessDate, bootstrapNonce]);

  useEffect(() => {
    if (!serverBusinessDate) return;
    if (!needsReport || rangeValidationError) {
      return;
    }

    const requestKey = `${effectiveStart}|${effectiveEnd}`;
    if (
      loadedKeyRef.current === requestKey &&
      loadedNonceRef.current === reloadNonce
    ) {
      let cancelled = false;
      const requestId = ++requestIdRef.current;
      void Promise.resolve().then(() => {
        if (!cancelled && requestIdRef.current === requestId) {
          setLoading(false);
        }
      });
      return () => {
        cancelled = true;
      };
    }

    let cancelled = false;
    const requestId = ++requestIdRef.current;

    void (async () => {
      // Defer state updates out of the synchronous effect body.
      await Promise.resolve();
      if (cancelled || requestIdRef.current !== requestId) return;

      setLoading(true);
      setRequestError(null);

      try {
        const res = await getOwnerSalesReportAction({
          startDate: effectiveStart,
          endDate: effectiveEnd,
        });
        if (cancelled || requestIdRef.current !== requestId) return;
        if (!res.success || !res.data) {
          loadedKeyRef.current = null;
          loadedNonceRef.current = -1;
          setRequestError({
            key: requestKey,
            message: res.error || 'Failed to load sales report.',
          });
          return;
        }
        const data = res.data;
        const serverKey = `${data.start_date}|${data.end_date}`;
        loadedKeyRef.current = serverKey;
        loadedNonceRef.current = reloadNonce;
        setLoadedReport({ key: serverKey, report: data });
        if (isValidBusinessDateString(String(data.current_business_date || ''))) {
          setServerBusinessDate(data.current_business_date);
        }
      } catch (err: unknown) {
        if (cancelled || requestIdRef.current !== requestId) return;
        loadedKeyRef.current = null;
        loadedNonceRef.current = -1;
        setRequestError({
          key: requestKey,
          message:
            err instanceof Error ? err.message : 'Failed to load sales report.',
        });
      } finally {
        if (!cancelled && requestIdRef.current === requestId) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    serverBusinessDate,
    needsReport,
    rangeValidationError,
    effectiveStart,
    effectiveEnd,
    reloadNonce,
  ]);

  const applyPreset = useCallback(
    (preset: ReportRangePreset) => {
      if (!serverBusinessDate) return;
      const next = resolveRangePreset(preset, serverBusinessDate);
      setRangePreset(preset);
      setRangeStart(next.startDate);
      setRangeEnd(next.endDate);
    },
    [serverBusinessDate]
  );

  const handleTabKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const direction = event.key === 'ArrowRight' ? 1 : -1;
      const nextIndex =
        (index + direction + REPORT_TABS.length) % REPORT_TABS.length;
      const nextTab = REPORT_TABS[nextIndex];
      setActiveTab(nextTab.id);
      const element = document.getElementById(`owner-report-tab-${nextTab.id}`);
      element?.focus();
    },
    []
  );

  const renderReportBody = () => {
    if (!serverBusinessDate) {
      if (bootstrapError && !loading) {
        return (
          <ReportErrorState
            message={bootstrapError}
            onRetry={() => {
              setBootstrapError(null);
              setBootstrapNonce((n) => n + 1);
            }}
          />
        );
      }
      return <ReportLoadingSkeleton />;
    }
    if (rangeValidationError) {
      return (
        <div
          role="alert"
          className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200 text-xs flex items-center gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{rangeValidationError}</span>
        </div>
      );
    }
    if (loading) {
      return <ReportLoadingSkeleton />;
    }
    const currentError =
      requestError && requestError.key === currentRequestKey
        ? requestError.message
        : null;
    if (currentError) {
      return (
        <ReportErrorState
          message={currentError}
          onRetry={() => {
            setRequestError(null);
            setReloadNonce((n) => n + 1);
          }}
        />
      );
    }
    const report =
      loadedReport && loadedReport.key === currentRequestKey
        ? loadedReport.report
        : null;
    // A report for a previous date range is never shown for the current selection.
    if (!report) {
      return <ReportLoadingSkeleton />;
    }

    switch (activeTab) {
      case 'daily':
        return <DailySalesPanel report={report} />;
      case 'trends':
        return <SalesTrendsPanel report={report} />;
      case 'products':
        return <ProductPerformancePanel report={report} />;
      case 'categories':
        return <CategoryPerformancePanel report={report} />;
      case 'payments':
        return <PaymentSummaryPanel report={report} />;
      case 'gst':
        return <GstSummaryPanel report={report} />;
      default:
        return null;
    }
  };

  return (
    <div className="space-y-5">
      <Card className="rounded-2xl border-border/90 shadow-xs py-0">
        <CardContent className="p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-black text-foreground tracking-tight">
                Sales &amp; Business Reports
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                Authoritative figures from finalized, server-confirmed orders. Business
                dates use Asia/Kolkata (IST).
              </p>
            </div>
            {needsReport && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setRequestError(null);
                  setReloadNonce((n) => n + 1);
                }}
                disabled={loading || !serverBusinessDate}
                aria-label="Refresh sales report"
                className="h-8 px-3 rounded-lg bg-elevated hover:bg-card text-xs font-bold cursor-pointer"
              >
                <RefreshCw
                  className={`size-3.5 ${loading ? 'animate-spin text-brand' : ''}`}
                />
                Refresh
              </Button>
            )}
          </div>

          <div
            role="tablist"
            aria-label="Owner reporting sections"
            className="flex flex-wrap gap-1.5 p-1 rounded-xl bg-elevated/80 border border-border/80"
          >
            {REPORT_TABS.map((tab, index) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  id={`owner-report-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-controls="owner-report-panel"
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => setActiveTab(tab.id)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                  className={`h-8 px-3 rounded-lg text-xs font-bold cursor-pointer transition-all ${
                    isActive
                      ? 'bg-primary text-primary-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground hover:bg-card/80'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {activeTab === 'daily' && (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <label
                htmlFor="owner-report-daily-date"
                className="text-xs font-bold text-muted-foreground"
              >
                Business Date (IST):
              </label>
              <input
                id="owner-report-daily-date"
                type="date"
                value={selectedDate}
                disabled={!serverBusinessDate}
                onChange={(e) => {
                  if (e.target.value) setSelectedDate(e.target.value);
                }}
                className="h-8 px-2.5 rounded-lg border border-border bg-elevated text-xs font-bold text-foreground tabular-nums"
              />
              <DatePicker
                value={selectedDate}
                disabled={!serverBusinessDate}
                todayDate={serverBusinessDate || undefined}
                onChange={(next) => {
                  if (next) setSelectedDate(next);
                }}
                ariaLabel="Open daily report calendar picker"
                className="h-8 text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!serverBusinessDate}
                onClick={() => {
                  if (serverBusinessDate) setSelectedDate(serverBusinessDate);
                }}
                className="h-8 px-3 rounded-lg bg-elevated hover:bg-card text-xs font-bold cursor-pointer"
              >
                Today
              </Button>
            </div>
          )}

          {needsReport && activeTab !== 'daily' && (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <span className="text-xs font-bold text-muted-foreground">
                Period:
              </span>
              {RANGE_PRESETS.map((preset) => (
                <Button
                  key={preset.id}
                  type="button"
                  variant={rangePreset === preset.id ? 'default' : 'outline'}
                  size="xs"
                  onClick={() => applyPreset(preset.id)}
                  aria-pressed={rangePreset === preset.id}
                  className={`h-8 px-3 rounded-lg text-xs font-bold cursor-pointer ${
                    rangePreset === preset.id
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-elevated text-muted-foreground hover:text-foreground hover:bg-card'
                  }`}
                >
                  {preset.label}
                </Button>
              ))}
              <label
                htmlFor="owner-report-range-start"
                className="text-xs font-bold text-muted-foreground ml-1"
              >
                From:
              </label>
              <input
                id="owner-report-range-start"
                type="date"
                value={rangeStart}
                onChange={(e) => {
                  setRangePreset('custom');
                  setRangeStart(e.target.value);
                }}
                className="h-8 px-2.5 rounded-lg border border-border bg-elevated text-xs font-bold text-foreground tabular-nums"
              />
              <label
                htmlFor="owner-report-range-end"
                className="text-xs font-bold text-muted-foreground"
              >
                To:
              </label>
              <input
                id="owner-report-range-end"
                type="date"
                value={rangeEnd}
                onChange={(e) => {
                  setRangePreset('custom');
                  setRangeEnd(e.target.value);
                }}
                className="h-8 px-2.5 rounded-lg border border-border bg-elevated text-xs font-bold text-foreground tabular-nums"
              />
            </div>
          )}
        </CardContent>
      </Card>

      <div
        id="owner-report-panel"
        role="tabpanel"
        aria-labelledby={`owner-report-tab-${activeTab}`}
      >
        <FadeInSection key={activeTab}>
          {activeTab === 'closure' ? (
            <OwnerDailyClosureView storeId={storeId} />
          ) : (
            renderReportBody()
          )}
        </FadeInSection>
      </div>
    </div>
  );
}
