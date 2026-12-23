import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const mockGetOwnerBillingMonitoringAction = vi.fn();

vi.mock('@/app/actions/billing-sessions', () => ({
  getOwnerBillingMonitoringAction: (...args: unknown[]) =>
    mockGetOwnerBillingMonitoringAction(...args),
  getBillingSessionDetailsAction: vi.fn(async () => ({ success: true, data: null })),
  reviewDelayedOfflineOrderAction: vi.fn(async () => ({ success: true })),
  ensureActiveBillingSessionAction: vi.fn(),
  startBillingSessionAction: vi.fn(),
}));

vi.mock('@/utils/supabase/client', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn().mockResolvedValue({ data: [], error: null }),
    })),
    channel: vi.fn(() => {
      const ch = {
        on: vi.fn().mockReturnThis(),
        subscribe: vi.fn().mockReturnThis(),
      };
      return ch;
    }),
    removeChannel: vi.fn(),
  })),
}));

import { BillingMonitoringView } from '@/components/owner/BillingMonitoringView';

const basePayload = {
  server_now: '2026-12-23T12:00:00.000Z',
  terminals: [],
  active_sessions: [],
  historical_sessions: [],
  recent_events: [],
  delayed_offline_orders: [],
  pending_delayed_review_count: 0,
};

describe('Phase 3 — Owner Monitoring Stale Connection State', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('marks data as stale when background refresh fails and clears it after recovery', async () => {
    let calls = 0;
    let recovered = false;
    mockGetOwnerBillingMonitoringAction.mockImplementation(async () => {
      calls += 1;
      if (calls === 1 || recovered) {
        return { success: true, data: basePayload };
      }
      return { success: false, error: 'Network unreachable' };
    });

    render(
      <BillingMonitoringView
        enableSse={false}
        pollIntervalMs={30}
        storeId="00000000-0000-0000-0000-000000000001"
      />
    );

    const staleWarning = await screen.findByLabelText('Stale Monitoring Data Warning', {}, {
      timeout: 2000,
    });
    expect(staleWarning).toBeInTheDocument();
    expect(screen.getByText(/Showing last known data/i)).toBeInTheDocument();

    recovered = true;
    await waitFor(
      () => {
        expect(
          screen.queryByLabelText('Stale Monitoring Data Warning')
        ).not.toBeInTheDocument();
      },
      { timeout: 2000 }
    );
  });

  it('shows progress state while loading without a stale warning', async () => {
    mockGetOwnerBillingMonitoringAction.mockResolvedValue({
      success: true,
      data: basePayload,
    });

    render(
      <BillingMonitoringView
        enableSse={false}
        pollIntervalMs={0}
        storeId="00000000-0000-0000-0000-000000000001"
      />
    );

    await waitFor(() =>
      expect(screen.getByText(/Current Status by Store & Terminal/i)).toBeInTheDocument()
    );
    expect(
      screen.queryByLabelText('Stale Monitoring Data Warning')
    ).not.toBeInTheDocument();
  });
});
