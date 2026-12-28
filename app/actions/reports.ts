'use server';

import { cookies } from 'next/headers';
import { createClient } from '@/utils/supabase/server';
import { requireOwner } from '@/lib/auth/rbac';
import type { OwnerSalesReportPayload } from '@/lib/reporting/types';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export interface OwnerReportActionResult<T = unknown> {
  success: boolean;
  error?: string;
  data?: T;
}

function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_ONLY_REGEX.test(value)) return false;
  const [year, month, day] = value.split('-').map((part) => Number.parseInt(part, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Owner-only authoritative sales and business reporting.
 * Delegates all aggregation to the read-only PostgreSQL RPC get_owner_sales_report(),
 * which enforces active-owner authorization, store isolation, finalized-order-only
 * totals (pending/rejected offline orders excluded), and integer paise arithmetic.
 */
export async function getOwnerSalesReportAction(options?: {
  startDate?: string | null;
  endDate?: string | null;
}): Promise<OwnerReportActionResult<OwnerSalesReportPayload>> {
  try {
    const { profile } = await requireOwner();

    const storeId = profile.store_id?.trim() || null;
    if (!storeId || !UUID_REGEX.test(storeId)) {
      return {
        success: false,
        error: 'Forbidden: Owner account is not assigned to a store.',
      };
    }

    const startDate = options?.startDate?.trim() || null;
    const endDate = options?.endDate?.trim() || null;

    if (startDate && !isValidIsoCalendarDate(startDate)) {
      return {
        success: false,
        error: 'Start date must be a valid date in YYYY-MM-DD format.',
      };
    }
    if (endDate && !isValidIsoCalendarDate(endDate)) {
      return {
        success: false,
        error: 'End date must be a valid date in YYYY-MM-DD format.',
      };
    }
    if (startDate && endDate && endDate < startDate) {
      return {
        success: false,
        error: 'End date cannot be earlier than start date.',
      };
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);

    const { data, error } = await supabase.rpc('get_owner_sales_report', {
      p_store_id: storeId,
      p_start_date: startDate,
      p_end_date: endDate,
    });

    if (error) {
      return { success: false, error: error.message };
    }

    return {
      success: true,
      data: data as unknown as OwnerSalesReportPayload,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error ? err.message : 'Failed to load sales report.',
    };
  }
}
