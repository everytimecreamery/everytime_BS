import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createClient } from '@/utils/supabase/server';
import { getOwnerBillingMonitoringAction } from '@/app/actions/billing-sessions';
import { fetchOwnerBillingMonitoringForStore } from '@/lib/billing/owner-monitoring';

const SSE_POLL_INTERVAL_MS = 5000;
const SSE_MAX_LIFETIME_MS = 4 * 60 * 1000; // Reconnect cleanly before JWT expiry so middleware can refresh cookies

function resolveErrorStatus(errorMessage?: string): number {
  const msg = errorMessage || '';
  if (/authentication required|session expired|invalid jwt|not signed in/i.test(msg)) {
    return 401;
  }
  if (/forbidden|unauthorized|profile not found|invalid role|deactivated/i.test(msg)) {
    return 403;
  }
  return 400;
}

/**
 * Owner Billing Monitoring BFF & Server-Sent Events (SSE) Endpoint.
 * - Strictly authenticated for Owner role via getOwnerBillingMonitoringAction().
 * - Supports ?mode=snapshot (JSON) for polling fallback and text/event-stream for live SSE.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('mode');
  const storeId = searchParams.get('storeId');
  const acceptHeader = request.headers.get('accept') || '';

  const initialResult = await getOwnerBillingMonitoringAction({
    storeId: storeId || null,
  });

  if (!initialResult.success) {
    return NextResponse.json(
      { success: false, error: initialResult.error },
      { status: resolveErrorStatus(initialResult.error) }
    );
  }

  if (mode === 'snapshot' || !acceptHeader.includes('text/event-stream')) {
    return NextResponse.json({
      success: true,
      data: initialResult.data,
    });
  }

  // Capture the initial verified store and access token so subsequent SSE ticks
  // validate the token via getUser(accessToken) without triggering refresh-token
  // rotation after SSE response headers are already flushed.
  const verifiedStoreId = initialResult.data?.store_id ?? null;
  let sseSupabase: ReturnType<typeof createClient> | null = null;
  let initialAccessToken: string | null = null;
  let tokenExpiresAtMs: number | null = null;

  try {
    const cookieStore = await cookies();
    const client = createClient(cookieStore);
    if (typeof client?.auth?.getSession === 'function') {
      const { data: sessionData } = await client.auth.getSession();
      if (sessionData?.session?.access_token) {
        sseSupabase = client;
        initialAccessToken = sessionData.session.access_token;
        if (typeof sessionData.session.expires_at === 'number') {
          tokenExpiresAtMs = sessionData.session.expires_at * 1000;
        }
      }
    }
  } catch {
    // Fallback cleanly in unit test environments
  }

  const streamStartedAtMs = Date.now();
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;

      const closeStream = () => {
        if (closed) return;
        closed = true;
        clearInterval(interval);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      const sendEvent = (eventName: string, payload: unknown) => {
        if (closed) return;
        try {
          const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closeStream();
        }
      };

      // Push initial authoritative snapshot immediately
      sendEvent('monitoring_update', initialResult.data);

      const interval = setInterval(async () => {
        if (closed) return;
        try {
          const elapsedMs = Date.now() - streamStartedAtMs;
          const tokenNearExpiry =
            tokenExpiresAtMs !== null && Date.now() >= tokenExpiresAtMs - 30_000;
          if (elapsedMs >= SSE_MAX_LIFETIME_MS || tokenNearExpiry) {
            sendEvent('stream_refresh', { reason: 'session_refresh_required' });
            closeStream();
            return;
          }

          if (sseSupabase && initialAccessToken && verifiedStoreId) {
            const { data: userData, error: userErr } =
              await sseSupabase.auth.getUser(initialAccessToken);
            if (userErr || !userData?.user) {
              sendEvent('auth_error', {
                error: 'Authentication required. Session expired or signed out.',
              });
              closeStream();
              return;
            }

            const { data: prof, error: profErr } = await sseSupabase
              .from('profiles')
              .select('role, is_active, store_id')
              .eq('id', userData.user.id)
              .maybeSingle();

            if (
              profErr ||
              !prof ||
              prof.role !== 'owner' ||
              prof.is_active === false ||
              prof.store_id !== verifiedStoreId
            ) {
              sendEvent('auth_error', {
                error: 'Forbidden: Owner access revoked or inactive.',
              });
              closeStream();
              return;
            }

            const latest = await fetchOwnerBillingMonitoringForStore(
              sseSupabase,
              verifiedStoreId
            );
            if (latest.success && latest.data) {
              sendEvent('monitoring_update', latest.data);
            }
            return;
          }

          const latest = await getOwnerBillingMonitoringAction({
            storeId: storeId || null,
          });
          if (latest.success && latest.data) {
            sendEvent('monitoring_update', latest.data);
          } else if (
            !latest.success &&
            /authentication required|forbidden|unauthorized|profile not found|invalid role|deactivated/i.test(
              latest.error || ''
            )
          ) {
            sendEvent('auth_error', { error: latest.error });
            closeStream();
          }
        } catch {
          // keep stream alive on transient network errors
        }
      }, SSE_POLL_INTERVAL_MS);

      request.signal.addEventListener('abort', () => {
        closeStream();
      });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
