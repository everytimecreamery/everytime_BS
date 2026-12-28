import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import {
  LOCAL_RECOVERY_TIMEOUT_MS,
  StaffOfflineRecoveryShell,
} from '@/components/staff/pos/StaffOfflineRecoveryShell';
import { OfflineSyncStatusBar } from '@/components/staff/pos/OfflineSyncStatusBar';
import {
  buildOfflineTransactionRecord,
  type LocalPersistenceResult,
  type OfflineTransactionRecord,
} from '@/lib/offline/indexedDb';
import type { PosOrder } from '@/lib/pos/order';
import type { ConnectivitySnapshot } from '@/lib/offline/connectivity';

const mocks = vi.hoisted(() => ({
  isIndexedDBAvailable: vi.fn(() => true),
  recoverInterruptedSyncingTransactions: vi.fn(async () => ({
    ok: true,
    data: [],
  })),
  getAllOfflineTransactionRecords: vi.fn(
    async (): Promise<LocalPersistenceResult<OfflineTransactionRecord[]>> => ({
      ok: true,
      data: [],
    })
  ),
  loadDraftTicketsFromIndexedDB: vi.fn(async () => ({ ok: true, data: null })),
  loadCachedSessionContext: vi.fn(async () => ({ ok: true, data: null })),
  loadSyncMetadata: vi.fn(async () => ({ ok: true, data: null })),
}));

vi.mock('@/lib/offline/indexedDb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/offline/indexedDb')>();
  return {
    ...actual,
    isIndexedDBAvailable: mocks.isIndexedDBAvailable,
    recoverInterruptedSyncingTransactions:
      mocks.recoverInterruptedSyncingTransactions,
    getAllOfflineTransactionRecords: mocks.getAllOfflineTransactionRecords,
    loadDraftTicketsFromIndexedDB: mocks.loadDraftTicketsFromIndexedDB,
    loadCachedSessionContext: mocks.loadCachedSessionContext,
    loadSyncMetadata: mocks.loadSyncMetadata,
  };
});

const SAMPLE_PENDING_ORDER: PosOrder = {
  id: '99999999-9999-4999-8999-999999999901',
  token: 'OFF-201',
  status: 'COMPLETED',
  items: [
    {
      lineId: 'gelato-vanilla::var=85ml::addon=none',
      productId: '22222222-2222-4222-8222-222222222201',
      productName: 'Madagascar Vanilla',
      variantId: '85ml',
      variantLabel: '85ml',
      unitPricePaise: 16900,
      quantity: 1,
      lineTotalPaise: 16900,
    },
  ],
  subtotalPaise: 16900,
  discountPaise: 0,
  taxPreviewPaise: 845,
  cgstPaise: 423,
  sgstPaise: 422,
  totalPaise: 17745,
  totalPayablePaise: 17745,
  totalQuantity: 1,
  discount: { type: 'none', percent: 0 },
  taxConfig: { ratePercent: 5, isProvisional: true },
  paymentStatus: 'PAID',
  paymentMethod: 'CASH',
  payments: [{ method: 'cash', amountPaise: 17745, upiUtr: null }],
  createdAt: '2026-12-13T09:10:00.000Z',
  updatedAt: '2026-12-13T09:10:00.000Z',
  completedAt: '2026-12-13T09:11:00.000Z',
  businessDate: '2026-12-13',
  syncStatus: 'PENDING_SYNC',
};

const PENDING_RECORD = buildOfflineTransactionRecord({
  order: SAMPLE_PENDING_ORDER,
  state: 'PENDING_SYNC',
  storeId: '00000000-0000-0000-0000-000000000001',
  authType: 'staff_pin',
});

const OFFLINE_CONNECTIVITY: ConnectivitySnapshot = {
  status: 'OFFLINE',
  browserOnline: false,
  backendReachable: false,
  authExpired: false,
  lastCheckedAt: null,
  lastHealthyAt: null,
  serverClockSkewMs: null,
  hasClockSkewWarning: false,
  lastError: 'Internet connection is offline.',
};

function renderShell() {
  return render(
    <StaffOfflineRecoveryShell
      disableAutoRedirect
      probeHealthImpl={vi.fn(async () => ({
        ok: false,
        backendReachable: false,
        authenticated: false,
        authExpired: false,
        error: 'offline in test',
      }))}
    />
  );
}

describe('Task 2.4 — Cold offline startup recovery lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isIndexedDBAvailable.mockReturnValue(true);
    mocks.getAllOfflineTransactionRecords.mockResolvedValue({
      ok: true,
      data: [],
    });
    mocks.loadDraftTicketsFromIndexedDB.mockResolvedValue({
      ok: true,
      data: null,
    });
    mocks.loadCachedSessionContext.mockResolvedValue({ ok: true, data: null });
    mocks.loadSyncMetadata.mockResolvedValue({ ok: true, data: null });
    localStorage.clear();
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
  });

  it('never reports a zero pending count while the local read is still in flight, then settles', async () => {
    let resolveRead:
      | ((value: LocalPersistenceResult<OfflineTransactionRecord[]>) => void)
      | undefined;
    mocks.getAllOfflineTransactionRecords.mockImplementation(
      () =>
        new Promise<LocalPersistenceResult<OfflineTransactionRecord[]>>(
          (resolve) => {
            resolveRead = resolve;
          }
        )
    );

    renderShell();

    // Loading state is honest: it must not claim an empty outbox or zero pending.
    expect(
      screen.getAllByText(/Reading IndexedDB\.\.\./i).length
    ).toBeGreaterThan(0);
    expect(screen.getByText(/Reading Local Outbox\.\.\./i)).toBeInTheDocument();
    expect(screen.queryByText(/Outbox Clear/i)).not.toBeInTheDocument();
    expect(screen.queryAllByText(/0 Pending Sync/i)).toHaveLength(0);
    expect(
      screen.queryByText(/No local offline transactions stored/i)
    ).not.toBeInTheDocument();

    await waitFor(() => {
      expect(mocks.getAllOfflineTransactionRecords).toHaveBeenCalled();
    });
    await act(async () => {
      resolveRead?.({ ok: true, data: [PENDING_RECORD] });
    });

    await waitFor(() => {
      expect(screen.getByText(/Order OFF-201/i)).toBeInTheDocument();
    });
    expect(screen.queryAllByText(/Reading IndexedDB\.\.\./i)).toHaveLength(0);
    expect(
      screen.getAllByText(/1 Pending Sync/i).length
    ).toBeGreaterThan(0);
    expect(screen.getByText(/1x Madagascar Vanilla/i)).toBeInTheDocument();
  });

  it('shows a controlled failure (not an empty outbox) and recovers exactly once after retry', async () => {
    mocks.getAllOfflineTransactionRecords.mockResolvedValueOnce({
      ok: false,
      errorCode: 'WRITE_FAILED',
      error: 'IndexedDB read failed while offline.',
      data: [],
    });

    renderShell();

    await waitFor(() => {
      expect(
        screen.getAllByText(/IndexedDB read failed while offline\./i).length
      ).toBeGreaterThan(0);
    });
    expect(screen.getByText(/Local Queue Unverified/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Local offline queue could not be read/i)
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/No local offline transactions stored/i)
    ).not.toBeInTheDocument();
    expect(screen.queryAllByText(/0 Pending Sync/i)).toHaveLength(0);

    // Fix the transient storage failure and retry through the supported path.
    mocks.getAllOfflineTransactionRecords.mockResolvedValue({
      ok: true,
      data: [PENDING_RECORD],
    });
    fireEvent.click(screen.getByRole('button', { name: /Retry Local Read/i }));

    await waitFor(() => {
      expect(screen.getByText(/Order OFF-201/i)).toBeInTheDocument();
    });
    expect(screen.getAllByText(/1x Madagascar Vanilla/i)).toHaveLength(1);
    expect(
      screen.getAllByText(/1 Pending Sync/i).length
    ).toBeGreaterThan(0);
    // Identity of the recovered transaction is unchanged (no duplicate record).
    expect(screen.getByText(/PENDING_SYNC/i)).toBeInTheDocument();
    expect(
      screen.queryByText(/Local offline queue could not be read/i)
    ).not.toBeInTheDocument();
  });

  it('settles with a controlled timeout instead of hanging on Reading IndexedDB', async () => {
    vi.useFakeTimers();
    mocks.getAllOfflineTransactionRecords.mockImplementation(
      () =>
        new Promise<LocalPersistenceResult<OfflineTransactionRecord[]>>(() => {
          // Never settles: simulates a stalled browser storage read.
        })
    );

    renderShell();
    expect(
      screen.getAllByText(/Reading IndexedDB\.\.\./i).length
    ).toBeGreaterThan(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOCAL_RECOVERY_TIMEOUT_MS + 50);
    });

    expect(screen.queryAllByText(/Reading IndexedDB\.\.\./i)).toHaveLength(0);
    expect(
      screen.getAllByText(/did not finish in time/i).length
    ).toBeGreaterThan(0);
    expect(
      screen.getByRole('button', { name: /Retry Local Read/i })
    ).toBeInTheDocument();
    expect(screen.queryAllByText(/Outbox Clear/i)).toHaveLength(0);
    expect(screen.getByText(/Outbox Unverified/i)).toBeInTheDocument();
  });

  it('OfflineSyncStatusBar labels the local read as in progress rather than "Outbox Clear"', () => {
    const { rerender } = render(
      <OfflineSyncStatusBar
        connectivity={OFFLINE_CONNECTIVITY}
        pendingCount={0}
        manualAttentionCount={0}
        pendingOwnerReviewCount={0}
        isSyncing={false}
        lastSuccessfulSyncAt={null}
        terminalNumber="01"
        isRecoveringLocal
      />
    );

    expect(screen.getByText(/Reading Local Outbox\.\.\./i)).toBeInTheDocument();
    expect(screen.queryByText(/Outbox Clear/i)).not.toBeInTheDocument();

    rerender(
      <OfflineSyncStatusBar
        connectivity={OFFLINE_CONNECTIVITY}
        pendingCount={0}
        manualAttentionCount={0}
        pendingOwnerReviewCount={0}
        isSyncing={false}
        lastSuccessfulSyncAt={null}
        terminalNumber="01"
      />
    );

    expect(screen.getByText(/Outbox Clear/i)).toBeInTheDocument();
    expect(
      screen.queryByText(/Reading Local Outbox\.\.\./i)
    ).not.toBeInTheDocument();
  });
});
