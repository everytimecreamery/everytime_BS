/**
 * Everytime Creamery — Owner Sales & Business Reporting Contracts (Phase 2)
 *
 * All monetary values are integer paise returned by the authoritative
 * PostgreSQL reporting RPC `get_owner_sales_report`.
 */

export interface FinalizedSalesTotals {
  order_count: number;
  gross_sales_paise: number;
  discount_paise: number;
  taxable_sales_paise: number;
  tax_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  net_sales_paise: number;
  average_order_value_paise: number;
}

export interface FinalizedPaymentsTotals {
  cash_paise: number;
  upi_paise: number;
  card_paise: number;
  total_collected_paise: number;
  payment_count: number;
}

export interface PendingOfflineReviewSummary {
  pending_count: number;
  pending_total_paise: number;
  rejected_count: number;
  rejected_total_paise: number;
  excluded_from_finalized_sales: boolean;
}

export interface DailySalesBreakdownRow {
  business_date: string;
  order_count: number;
  gross_sales_paise: number;
  discount_paise: number;
  taxable_sales_paise: number;
  tax_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  net_sales_paise: number;
  average_order_value_paise: number;
  cash_paise: number;
  upi_paise: number;
  card_paise: number;
  total_collected_paise: number;
}

export interface ProductPerformanceRow {
  menu_item_id: string | null;
  product_name: string;
  quantity_sold: number;
  gross_sales_paise: number;
  allocated_discount_paise: number;
  discounted_sales_paise: number;
  order_count: number;
}

export interface ProductPerformanceTotals {
  quantity_sold: number;
  gross_sales_paise: number;
  allocated_discount_paise: number;
  discounted_sales_paise: number;
}

export interface GstSummary {
  taxable_sales_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  total_gst_paise: number;
  net_sales_paise: number;
  tax_split_mismatch_count: number;
  order_total_mismatch_count: number;
}

export interface PaymentSummary {
  cash_paise: number;
  upi_paise: number;
  card_paise: number;
  total_collected_paise: number;
  payment_count: number;
  cash_payment_count: number;
  upi_payment_count: number;
  card_payment_count: number;
  paid_order_count: number;
  split_payment_order_count: number;
  split_payment_total_paise: number;
  collected_minus_net_paise: number;
}

export interface CategoryPerformanceLimitation {
  supported: false;
  reason: string;
}

export interface OwnerSalesReportPayload {
  server_now: string;
  store_id: string;
  current_business_date: string;
  start_date: string;
  end_date: string;
  finalized_sales: FinalizedSalesTotals;
  finalized_payments: FinalizedPaymentsTotals;
  pending_offline_review: PendingOfflineReviewSummary;
  daily_breakdown: DailySalesBreakdownRow[];
  gst_summary: GstSummary;
  payment_summary: PaymentSummary;
  product_performance: ProductPerformanceRow[];
  product_performance_totals: ProductPerformanceTotals;
  category_performance: CategoryPerformanceLimitation;
  business_day_cutoff_hour: number;
}
