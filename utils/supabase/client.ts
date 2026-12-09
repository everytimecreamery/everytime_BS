import { createBrowserClient } from '@supabase/ssr';
import type { Database } from '@/lib/supabase/database.types';
import { getSupabasePublicConfig } from '@/utils/supabase/config';

/**
 * Cookie-backed browser Supabase client (@supabase/ssr).
 * Shares the exact same HTTP cookies managed by Next.js Middleware,
 * Server Components, and Server Actions. Never uses service-role credentials.
 */
export const createClient = () => {
  const { supabaseUrl, supabaseKey } = getSupabasePublicConfig();
  return createBrowserClient<Database>(supabaseUrl, supabaseKey);
};
