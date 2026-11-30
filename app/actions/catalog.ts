'use server';

import { cookies } from 'next/headers';
import { createClient } from '@/utils/supabase/server';
import { createServerAdminClient } from '@/lib/supabase/server';
import { requireStaff } from '@/lib/auth/rbac';

export interface StaffCatalogActionResult {
  success: boolean;
  error?: string;
  data?: {
    categories: Record<string, unknown>[];
    items: Record<string, unknown>[];
  };
}

/**
 * Authenticated Staff / Owner catalog loader.
 * Supports both Supabase Auth sessions and Staff PIN sessions without exposing service keys.
 */
export async function getStaffMenuCatalogAction(): Promise<StaffCatalogActionResult> {
  try {
    const auth = await requireStaff();

    const supabase =
      auth.authType === 'staff_pin'
        ? createServerAdminClient()
        : createClient(await cookies());

    const [catRes, itemsRes] = await Promise.all([
      supabase
        .from('categories')
        .select('*')
        .eq('is_archived', false)
        .order('sort_order', { ascending: true }),
      supabase
        .from('menu_items')
        .select('*, menu_variants(*)')
        .eq('is_archived', false)
        .order('name', { ascending: true }),
    ]);

    if (catRes.error) {
      return { success: false, error: catRes.error.message };
    }
    if (itemsRes.error) {
      return { success: false, error: itemsRes.error.message };
    }

    return {
      success: true,
      data: {
        categories: (catRes.data || []) as Record<string, unknown>[],
        items: (itemsRes.data || []) as Record<string, unknown>[],
      },
    };
  } catch (err: unknown) {
    return {
      success: false,
      error:
        err instanceof Error ? err.message : 'Failed to load staff menu catalog.',
    };
  }
}
