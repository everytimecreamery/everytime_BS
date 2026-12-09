export interface SupabasePublicConfig {
  supabaseUrl: string;
  supabaseKey: string;
}

/**
 * Resolves and validates public Supabase configuration for browser, server SSR,
 * and middleware clients.
 *
 * Security invariants:
 * - Uses direct `process.env.NEXT_PUBLIC_*` property accesses so Next.js can
 *   statically inline public configuration into client bundles.
 * - Fails closed when URL or public anon/publishable key is missing or invalid.
 * - Never falls back to a hardcoded production project URL or key.
 * - Never logs or includes raw environment values or keys in error messages.
 */
export function getSupabasePublicConfig(): SupabasePublicConfig {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? '';
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    '';

  if (!supabaseUrl) {
    throw new Error(
      'Missing required Supabase configuration: NEXT_PUBLIC_SUPABASE_URL must be set.'
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(supabaseUrl);
  } catch {
    throw new Error(
      'Invalid Supabase configuration: NEXT_PUBLIC_SUPABASE_URL must be a valid http(s) URL.'
    );
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      'Invalid Supabase configuration: NEXT_PUBLIC_SUPABASE_URL must use http: or https:.'
    );
  }

  if (!supabaseKey) {
    throw new Error(
      'Missing required Supabase configuration: NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY or NEXT_PUBLIC_SUPABASE_ANON_KEY must be set.'
    );
  }

  return { supabaseUrl, supabaseKey };
}
