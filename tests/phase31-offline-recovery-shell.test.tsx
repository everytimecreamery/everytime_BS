import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { StaffOfflineRecoveryShell } from '@/components/staff/pos/StaffOfflineRecoveryShell';
import { OfflineSyncStatusBar } from '@/components/staff/pos/OfflineSyncStatusBar';
import {
  createInitialPwaStatus,
  usePwaLifecycle,
} from '@/lib/pwa/serviceWorkerClient';
import {
  buildOfflineTransactionRecord,
  saveCachedSessionContext,
  saveDraftTicketsToIndexedDB,
  saveOfflineTransactionRecord,
  getAllOfflineTransactionRecords,
} from '@/lib/offline/indexedDb';
import type { PosOrder } from '@/lib/pos/order';
import type { ConnectivitySnapshot } from '@/lib/offline/connectivity';

// ---------------------------------------------------------------------------
// Minimal deterministic in-memory IDBFactory shim for cold offline shell tests
// ---------------------------------------------------------------------------
function createInMemoryIDBFactory() {
  const databases = new Map<
    string,
    {
      version: number;
      stores: Map<
        string,
        { keyPath: string; rows: Map<string, unknown>; indexes: Set<string> }
      >;
    }
  >();

  function fireAsync(fn: () => void) {
    queueMicrotask(fn);
  }

  function makeRequest<T = unknown>() {
    return {
      result: undefined as T,
      error: null as Error | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
    };
  }

  function buildStoreWrapper(storeMeta: {
    keyPath: string;
    rows: Map<string, unknown>;
    indexes: Set<string>;
  }) {
    return {
      keyPath: storeMeta.keyPath,
      indexNames: { contains: (name: string) => storeMeta.indexes.has(name) },
      createIndex: (name: string) => {
        storeMeta.indexes.add(name);
        return {};
      },
      get: (key: string) => {
        const req = makeRequest();
        fireAsync(() => {
          req.result = storeMeta.rows.has(key)
            ? structuredClone(storeMeta.rows.get(key))
            : undefined;
          req.onsuccess?.({ target: req } as unknown as Event);
        });
        return req;
      },
      getAll: () => {
        const req = makeRequest();
        fireAsync(() => {
          req.result = Array.from(storeMeta.rows.values()).map((r) =>
            structuredClone(r)
          );
          req.onsuccess?.({ target: req } as unknown as Event);
        });
        return req;
      },
      put: (val: Record<string, unknown>) => {
        const req = makeRequest();
        fireAsync(() => {
          const key = String(val[storeMeta.keyPath]);
          storeMeta.rows.set(key, structuredClone(val));
          req.result = key;
          req.onsuccess?.({ target: req } as unknown as Event);
        });
        return req;
      },
      delete: (key: string) => {
        const req = makeRequest();
        fireAsync(() => {
          storeMeta.rows.delete(key);
          req.onsuccess?.({ target: req } as unknown as Event);
        });
        return req;
      },
      clear: () => {
        const req = makeRequest();
        fireAsync(() => {
          storeMeta.rows.clear();
          req.onsuccess?.({ target: req } as unknown as Event);
        });
        return req;
      },
    };
  }

  return {
    open(name: string, version = 1) {
      const req = makeRequest<IDBDatabase>();
      fireAsync(() => {
        let meta = databases.get(name);
        const oldVersion = meta ? meta.version : 0;
        if (!meta) {
          meta = { version, stores: new Map() };
          databases.set(name, meta);
        }

        const db = {
          name,
          version,
          objectStoreNames: {
            contains: (s: string) => meta!.stores.has(s),
          },
          createObjectStore: (
            storeName: string,
            opts: { keyPath: string }
          ) => {
            const storeMeta = {
              keyPath: opts.keyPath,
              rows: new Map<string, unknown>(),
              indexes: new Set<string>(),
            };
            meta!.stores.set(storeName, storeMeta);
            return buildStoreWrapper(storeMeta);
          },
          transaction: (storeNames: string | string[]) => {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const tx = {
              error: null as Error | null,
              oncomplete: null as (() => void) | null,
              onerror: null as (() => void) | null,
              onabort: null as (() => void) | null,
              objectStore: (sName: string) => {
                if (!names.includes(sName)) {
                  throw new Error(`Store ${sName} not in transaction`);
                }
                const sm = meta!.stores.get(sName);
                if (!sm) throw new Error(`Store ${sName} does not exist`);
                return buildStoreWrapper(sm);
              },
            };
            setTimeout(() => {
              tx.oncomplete?.();
            }, 0);
            return tx;
          },
          close: () => undefined,
        };

        req.result = db as unknown as IDBDatabase;
        if (oldVersion < version && req.onupgradeneeded) {
          req.onupgradeneeded({
            oldVersion,
            newVersion: version,
            target: req,
          } as unknown as IDBVersionChangeEvent);
          meta.version = version;
        }
        req.onsuccess?.({ target: req } as unknown as Event);
      });
      return req;
    },
  };
}

const SAMPLE_PENDING_ORDER: PosOrder = {
  id: '99999999-9999-4999-8999-999999999901',
  token: 'OFF-101',
  status: 'COMPLETED',
  items: [
    {
      lineId: 'gelato-vanilla::var=85ml::addon=none',
      productId: '22222222-2222-4222-8222-222222222201',
      productName: 'Classic Vanilla',
      variantId: '85ml',
      variantLabel: '85ml',
      unitPricePaise: 16900,
      quantity: 2,
      lineTotalPaise: 33800,
    },
  ],
  subtotalPaise: 33800,
  discountPaise: 0,
  taxPreviewPaise: 1690,
  cgstPaise: 845,
  sgstPaise: 845,
  totalPaise: 35490,
  totalPayablePaise: 35490,
  totalQuantity: 2,
  discount: { type: 'none', percent: 0 },
  taxConfig: { ratePercent: 5, isProvisional: true },
  paymentStatus: 'PAID',
  paymentMethod: 'UPI',
  upiUtr: '412345678909',
  payments: [{ method: 'upi', amountPaise: 35490, upiUtr: '412345678909' }],
  createdAt: '2026-12-08T09:10:00.000Z',
  updatedAt: '2026-12-08T09:10:00.000Z',
  completedAt: '2026-12-08T09:11:00.000Z',
  businessDate: '2026-12-08',
  syncStatus: 'PENDING_SYNC',
};

const SAMPLE_ACTIVE_DRAFT: PosOrder = {
  id: '88888888-8888-4888-8888-888888888802',
  token: '#002',
  status: 'PROCESSING',
  items: [
    {
      lineId: 'waffle-nutella::var=default::addon=scoop-vanilla',
      productId: '22222222-2222-4222-8222-222222222202',
      productName: 'Nutella Bliss',
      addOnId: 'scoop-vanilla',
      addOnLabel: 'Vanilla Scoop',
      unitPricePaise: 24900,
      quantity: 1,
      lineTotalPaise: 24900,
    },
  ],
  subtotalPaise: 24900,
  discountPaise: 0,
  taxPreviewPaise: 1245,
  cgstPaise: 623,
  sgstPaise: 622,
  totalPaise: 26145,
  totalPayablePaise: 26145,
  totalQuantity: 1,
  discount: { type: 'none', percent: 0 },
  taxConfig: { ratePercent: 5, isProvisional: true },
  paymentStatus: 'UNPAID',
  paymentMethod: null,
  createdAt: '2026-12-08T09:12:00.000Z',
  updatedAt: '2026-12-08T09:12:00.000Z',
  completedAt: null,
};

describe('Phase 3.1 — Cold Offline Application Shell, IndexedDB Recovery & Auth Protection', () => {
  const originalIndexedDB = globalThis.indexedDB;

  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: createInMemoryIDBFactory(),
    });
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: false,
    });

    // Seed IndexedDB before cold offline boot
    await saveOfflineTransactionRecord(
      buildOfflineTransactionRecord({
        order: SAMPLE_PENDING_ORDER,
        state: 'PENDING_SYNC',
        storeId: '00000000-0000-0000-0000-000000000001',
        authType: 'staff_pin',
      })
    );
    await saveDraftTicketsToIndexedDB(
      [SAMPLE_ACTIVE_DRAFT],
      SAMPLE_ACTIVE_DRAFT.id
    );
    await saveCachedSessionContext({
      storeId: '00000000-0000-0000-0000-000000000001',
      terminalId: '00000000-0000-0000-0000-000000000002',
      terminalNumber: '01',
      deviceName: 'Counter Terminal #01',
      billingSessionId: '55555555-5555-4555-8555-555555555551',
      billingStartedAt: '2026-12-08T08:00:00.000Z',
      staffMemberId: '44444444-4444-4444-8444-444444444441',
      staffMemberName: 'Rohan Sharma',
      cashierCode: 'ROHAN-01',
      actorId: '22222222-2222-2222-8222-222222222222',
      authType: 'staff_pin',
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: originalIndexedDB,
    });
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
  });

  it('recovers IndexedDB pending transactions and active cart drafts offline without fabricating online or authenticated state', async () => {
    const onRestoreLivePos = vi.fn();
    const probeHealthMock = vi.fn();

    render(
      <StaffOfflineRecoveryShell
        onRestoreLivePos={onRestoreLivePos}
        probeHealthImpl={probeHealthMock}
      />
    );

    // Offline & unverified authentication states are unmistakably shown
    expect(screen.getByText(/Offline Mode \(Local IndexedDB\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Offline Shell Ready/i)).toBeInTheDocument();
    expect(screen.getByText(/Auth Unverified Offline/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Cold Offline Recovery Mode — Authentication Unverified/i)
    ).toBeInTheDocument();

    // Must NOT claim online or trigger restore
    expect(screen.queryByText(/Online · Backend Ready/i)).not.toBeInTheDocument();
    expect(onRestoreLivePos).not.toHaveBeenCalled();
    expect(probeHealthMock).not.toHaveBeenCalled();

    // Recovers pending transaction from IndexedDB with honest unconfirmed payment status
    await waitFor(() => {
      expect(screen.getByText(/Order OFF-101/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/2x Classic Vanilla/i)).toBeInTheDocument();
    expect(screen.getByText(/Unconfirmed Local Payment/i)).toBeInTheDocument();
    expect(screen.getByText(/PENDING_SYNC/i)).toBeInTheDocument();
    expect(screen.queryByText(/Server Confirmed/i)).not.toBeInTheDocument();

    // Recovers active cart draft from IndexedDB
    expect(screen.getByText(/Draft #002/i)).toBeInTheDocument();
    expect(screen.getByText(/1x Nutella Bliss/i)).toBeInTheDocument();
    expect(screen.getByText(/Vanilla Scoop/i)).toBeInTheDocument();

    // Inspecting local receipt shows honest unconfirmed offline notice
    fireEvent.click(screen.getByRole('button', { name: /View Local Receipt/i }));
    expect(
      screen.getByRole('dialog', { name: /Local receipt for order OFF-101/i })
    ).toBeInTheDocument();
  });

  it('shows Authentication Required and pauses sync without redirecting when backend returns 401 on reconnect, preserving IndexedDB', async () => {
    const onRestoreLivePos = vi.fn();
    const probeHealthMock = vi.fn(async () => ({
      ok: false,
      backendReachable: true,
      authenticated: false,
      authExpired: true,
      serverNow: '2026-12-08T10:00:00.000Z',
      error: 'Authentication session expired.',
    }));

    render(
      <StaffOfflineRecoveryShell
        onRestoreLivePos={onRestoreLivePos}
        probeHealthImpl={probeHealthMock}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/Order OFF-101/i)).toBeInTheDocument();
    });

    // Simulate network restored, but server reports expired auth (401)
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    fireEvent(window, new Event('online'));

    await waitFor(() => {
      expect(
        screen.getByText(/Authentication Required — Synchronization Paused/i)
      ).toBeInTheDocument();
    });
    expect(screen.getByRole('link', { name: /Sign In to Resume POS/i })).toHaveAttribute(
      'href',
      '/owner/login?redirect=/staff&error=session_expired'
    );
    expect(onRestoreLivePos).not.toHaveBeenCalled();

    // IndexedDB records must remain 100% preserved
    const stored = await getAllOfflineTransactionRecords();
    expect(stored.ok).toBe(true);
    expect(stored.data?.length).toBe(1);
    expect(stored.data?.[0]?.localId).toBe(SAMPLE_PENDING_ORDER.id);
  });

  it('restores live Staff POS only after /api/pos/health confirms both backendReachable and authenticated', async () => {
    const onRestoreLivePos = vi.fn();
    const probeHealthMock = vi.fn(async () => ({
      ok: true,
      backendReachable: true,
      authenticated: true,
      authExpired: false,
      serverNow: '2026-12-08T10:05:00.000Z',
    }));

    render(
      <StaffOfflineRecoveryShell
        onRestoreLivePos={onRestoreLivePos}
        probeHealthImpl={probeHealthMock}
      />
    );

    await waitFor(() => {
      expect(screen.getByText(/Order OFF-101/i)).toBeInTheDocument();
    });

    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    fireEvent(window, new Event('online'));

    await waitFor(() => {
      expect(onRestoreLivePos).toHaveBeenCalledTimes(1);
    });
    expect(
      screen.getByText(/Connection & Staff Session Verified — Restoring Live Staff POS/i)
    ).toBeInTheDocument();
  });

  it('OfflineSyncStatusBar separates Offline Shell Ready from backend connectivity and disables update during active checkout', () => {
    const offlineConn: ConnectivitySnapshot = {
      status: 'BACKEND_UNAVAILABLE',
      browserOnline: true,
      backendReachable: false,
      authExpired: false,
      lastCheckedAt: null,
      lastHealthyAt: null,
      serverClockSkewMs: null,
      hasClockSkewWarning: false,
      lastError: 'Backend unreachable',
    };
    const onApplyUpdate = vi.fn();

    render(
      <OfflineSyncStatusBar
        connectivity={offlineConn}
        pendingCount={2}
        manualAttentionCount={0}
        pendingOwnerReviewCount={0}
        isSyncing={false}
        lastSuccessfulSyncAt={null}
        terminalNumber="01"
        offlineShellReady={true}
        updateAvailable={true}
        isUpdateDeferred={true}
        updateDeferredReason="Update deferred while payment checkout is active."
        onApplyUpdate={onApplyUpdate}
      />
    );

    // Offline Shell Ready must never make connectivity look online
    expect(screen.getByText(/Backend Unavailable \(Local Safe\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Offline Shell Ready/i)).toBeInTheDocument();
    expect(screen.getByText(/New Version Available/i)).toBeInTheDocument();

    const updateBtn = screen.getByRole('button', { name: /Update Deferred/i });
    expect(updateBtn).toBeDisabled();
    fireEvent.click(updateBtn);
    expect(onApplyUpdate).not.toHaveBeenCalled();
  });

  it('usePwaLifecycle keeps initial SSR state deterministic and transitions to unsupported post-mount when Service Workers are unavailable', async () => {
    const initial = createInitialPwaStatus();
    expect(initial.registrationState).toBe('idle');
    expect(initial.supported).toBe(false);

    const originalDesc = Object.getOwnPropertyDescriptor(
      window.navigator,
      'serviceWorker'
    );
    // Ensure 'serviceWorker' is absent from navigator
    delete (window.navigator as unknown as Record<string, unknown>).serviceWorker;

    function HookProbe() {
      const { pwaStatus } = usePwaLifecycle({ forceEnable: true });
      return (
        <div>
          <span data-testid="sw-state">{pwaStatus.registrationState}</span>
          <span data-testid="sw-supported">{String(pwaStatus.supported)}</span>
        </div>
      );
    }

    try {
      render(<HookProbe />);
      expect(screen.getByTestId('sw-state')).toHaveTextContent('idle');
      expect(screen.getByTestId('sw-supported')).toHaveTextContent('false');

      await waitFor(() => {
        expect(screen.getByTestId('sw-state')).toHaveTextContent('unsupported');
      });
      expect(screen.getByTestId('sw-supported')).toHaveTextContent('false');
    } finally {
      if (originalDesc) {
        Object.defineProperty(window.navigator, 'serviceWorker', originalDesc);
      }
    }
  });
});
