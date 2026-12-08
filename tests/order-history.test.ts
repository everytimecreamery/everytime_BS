import { describe, it, expect, beforeEach } from 'vitest';
import * as orderHistoryModule from '@/lib/pos/orderHistory';
import {
  loadOrderHistory,
  addOrderToHistory,
  clearOrderHistory,
  filterAndSortOrderHistory,
  calculateHistoryRevenuePaise,
  calculatePaymentDifference,
  isOrderFinalizedForReporting,
  isLegacyLocalOnlyOrder,
  classifyLocalOrderSyncStatus,
  normalizeLocalOrderSyncStatus,
  isActionableUnsyncedOrder,
  isAutoRetryableOfflineOrder,
  mergeDatabaseAndLocalOrders,
  reconcileConfirmedDatabaseOrdersInHistory,
  markOrderSyncedInHistory,
  markOrderSyncFailedInHistory,
  markOrderPendingOwnerReviewInHistory,
  markOrderRejectedInHistory,
} from '@/lib/pos/orderHistory';
import { createNewPosOrder, addItemToOrder, completeOrderPayment, PosOrder } from '@/lib/pos/order';
import { isValidUUID } from '@/lib/utils';

describe('Permanent Order History Unit Tests', () => {
  beforeEach(() => {
    clearOrderHistory();
  });

  it('1. Loads empty order history initially', () => {
    const history = loadOrderHistory();
    expect(history).toEqual([]);
  });

  it('2. Adds completed orders to permanent history and persists to storage', () => {
    let order1 = createNewPosOrder('#001');
    order1 = addItemToOrder(order1, {
      productId: 'gelato-classic-vanilla',
      productName: 'Classic Vanilla',
      variantLabel: '85ml',
      unitPricePaise: 16900,
    });
    order1 = completeOrderPayment(order1, 'CASH', 20000, 2255);

    const updated = addOrderToHistory(order1);
    expect(updated).toHaveLength(1);
    expect(updated[0].token).toBe('#001');
    expect(updated[0].paymentMethod).toBe('CASH');

    // Verify retrieval from loadOrderHistory
    const retrieved = loadOrderHistory();
    expect(retrieved).toHaveLength(1);
    expect(retrieved[0].id).toBe(order1.id);
  });

  it('3. Strictly prevents duplicate entries for the same order ID', () => {
    let order = createNewPosOrder('#001');
    order = addItemToOrder(order, {
      productId: 'extra-wafer-cone',
      productName: 'Wafer Cone',
      unitPricePaise: 1500,
    });
    order = completeOrderPayment(order, 'UPI');

    addOrderToHistory(order);
    addOrderToHistory(order); // duplicate call
    addOrderToHistory(order); // duplicate call

    const history = loadOrderHistory();
    expect(history).toHaveLength(1);
  });

  it('4. Searches orders by order token and product name', () => {
    let o1 = createNewPosOrder('#001');
    o1 = addItemToOrder(o1, { productId: 'p1', productName: 'Classic Vanilla', unitPricePaise: 16900 });
    o1 = completeOrderPayment(o1, 'CASH');

    let o2 = createNewPosOrder('#002');
    o2 = addItemToOrder(o2, { productId: 'p2', productName: 'Nutella Bliss', unitPricePaise: 24900 });
    o2 = completeOrderPayment(o2, 'UPI');

    let o3 = createNewPosOrder('#003');
    o3 = addItemToOrder(o3, { productId: 'p3', productName: 'Mango Sorbet', unitPricePaise: 16900 });
    o3 = completeOrderPayment(o3, 'CARD');

    const orders = [o1, o2, o3];

    // Search by token
    const tokenSearch = filterAndSortOrderHistory(orders, { searchQuery: '002' });
    expect(tokenSearch).toHaveLength(1);
    expect(tokenSearch[0].token).toBe('#002');

    // Search by item name
    const itemSearch = filterAndSortOrderHistory(orders, { searchQuery: 'nutella' });
    expect(itemSearch).toHaveLength(1);
    expect(itemSearch[0].token).toBe('#002');

    // Search by product variant
    const vanillaSearch = filterAndSortOrderHistory(orders, { searchQuery: 'vanilla' });
    expect(vanillaSearch).toHaveLength(1);
    expect(vanillaSearch[0].token).toBe('#001');
  });

  it('5. Filters orders by date ranges (today, yesterday, week, month, custom)', () => {
    const refDate = new Date('2026-11-08T15:00:00Z');

    let todayOrder = createNewPosOrder('#001');
    todayOrder = addItemToOrder(todayOrder, { productId: 'p1', productName: 'P1', unitPricePaise: 10000 });
    todayOrder = completeOrderPayment(todayOrder, 'CASH', undefined, undefined, '2026-11-08T10:00:00Z');

    let yestOrder = createNewPosOrder('#002');
    yestOrder = addItemToOrder(yestOrder, { productId: 'p2', productName: 'P2', unitPricePaise: 20000 });
    yestOrder = completeOrderPayment(yestOrder, 'UPI', undefined, undefined, '2026-11-07T14:00:00Z');

    let oldOrder = createNewPosOrder('#003');
    oldOrder = addItemToOrder(oldOrder, { productId: 'p3', productName: 'P3', unitPricePaise: 30000 });
    oldOrder = completeOrderPayment(oldOrder, 'CARD', undefined, undefined, '2026-10-15T09:00:00Z');

    const orders = [todayOrder, yestOrder, oldOrder];

    // Filter Today
    const todayResults = filterAndSortOrderHistory(orders, { dateFilter: 'today' }, refDate);
    expect(todayResults.map((o) => o.token)).toEqual(['#001']);

    // Filter Yesterday
    const yestResults = filterAndSortOrderHistory(orders, { dateFilter: 'yesterday' }, refDate);
    expect(yestResults.map((o) => o.token)).toEqual(['#002']);

    // Filter Week (last 7 days from Nov 8: Nov 2 to Nov 8)
    const weekResults = filterAndSortOrderHistory(orders, { dateFilter: 'week' }, refDate);
    expect(weekResults.map((o) => o.token)).toEqual(['#001', '#002']);

    // Filter Month (Nov 2026)
    const monthResults = filterAndSortOrderHistory(orders, { dateFilter: 'month' }, refDate);
    expect(monthResults.map((o) => o.token)).toEqual(['#001', '#002']);

    // Custom Date Range (Oct 10 to Oct 20)
    const customResults = filterAndSortOrderHistory(
      orders,
      { dateFilter: 'custom', customStartDate: '2026-10-10', customEndDate: '2026-10-20' },
      refDate
    );
    expect(customResults.map((o) => o.token)).toEqual(['#003']);
  });

  it('6. Sorts orders by newest, oldest, highest amount, and lowest amount', () => {
    let o1 = createNewPosOrder('#001');
    o1 = addItemToOrder(o1, { productId: 'p1', productName: 'P1', unitPricePaise: 10000 });
    o1 = completeOrderPayment(o1, 'CASH');
    o1.completedAt = '2026-11-08T09:00:00Z';

    let o2 = createNewPosOrder('#002');
    o2 = addItemToOrder(o2, { productId: 'p2', productName: 'P2', unitPricePaise: 50000 });
    o2 = completeOrderPayment(o2, 'UPI');
    o2.completedAt = '2026-11-08T12:00:00Z';

    let o3 = createNewPosOrder('#003');
    o3 = addItemToOrder(o3, { productId: 'p3', productName: 'P3', unitPricePaise: 25000 });
    o3 = completeOrderPayment(o3, 'CARD');
    o3.completedAt = '2026-11-08T10:00:00Z';

    const orders = [o1, o2, o3];

    // Newest First (default)
    const newest = filterAndSortOrderHistory(orders, { sortOption: 'newest' });
    expect(newest.map((o) => o.token)).toEqual(['#002', '#003', '#001']);

    // Oldest First
    const oldest = filterAndSortOrderHistory(orders, { sortOption: 'oldest' });
    expect(oldest.map((o) => o.token)).toEqual(['#001', '#003', '#002']);

    // Highest Amount
    const highest = filterAndSortOrderHistory(orders, { sortOption: 'highest' });
    expect(highest[0].token).toBe('#002');

    // Lowest Amount
    const lowest = filterAndSortOrderHistory(orders, { sortOption: 'lowest' });
    expect(lowest[0].token).toBe('#001');
  });

  it('7. Calculates total revenue fail-closed: only COMPLETED + SYNCED orders count as finalized sales', () => {
    let o1 = createNewPosOrder('#001');
    o1 = addItemToOrder(o1, { productId: 'p1', productName: 'P1', unitPricePaise: 10000 });
    o1 = { ...completeOrderPayment(o1, 'CASH'), syncStatus: 'SYNCED' };

    let o2 = createNewPosOrder('#002');
    o2 = addItemToOrder(o2, { productId: 'p2', productName: 'P2', unitPricePaise: 20000 });
    o2 = { ...completeOrderPayment(o2, 'UPI'), syncStatus: 'SYNCED' };

    let rawUndefined = createNewPosOrder('#003');
    rawUndefined = addItemToOrder(rawUndefined, { productId: 'p3', productName: 'P3', unitPricePaise: 15000 });
    rawUndefined = completeOrderPayment(rawUndefined, 'CASH'); // syncStatus: undefined

    const nonFinalizedStatuses: Array<PosOrder['syncStatus']> = [
      undefined,
      'LOCAL_ONLY',
      'LEGACY_LOCAL_ONLY',
      'PENDING_SYNC',
      'SYNC_FAILED',
      'PENDING_OWNER_REVIEW',
      'REJECTED',
    ];

    for (const status of nonFinalizedStatuses) {
      expect(isOrderFinalizedForReporting({ ...rawUndefined, syncStatus: status })).toBe(false);
    }

    // Non-COMPLETED order is excluded even if syncStatus is SYNCED
    expect(
      isOrderFinalizedForReporting({ ...o1, status: 'PROCESSING', syncStatus: 'SYNCED' })
    ).toBe(false);

    expect(isOrderFinalizedForReporting(o1)).toBe(true);
    expect(isOrderFinalizedForReporting(o2)).toBe(true);

    const total = calculateHistoryRevenuePaise([
      o1,
      o2,
      rawUndefined,
      { ...rawUndefined, id: 'ord_8_f96hg', syncStatus: 'LEGACY_LOCAL_ONLY' },
      { ...rawUndefined, syncStatus: 'PENDING_SYNC' },
      { ...rawUndefined, syncStatus: 'SYNC_FAILED' },
      { ...rawUndefined, syncStatus: 'PENDING_OWNER_REVIEW' },
      { ...rawUndefined, syncStatus: 'REJECTED' },
    ]);
    expect(total).toBe(o1.totalPaise + o2.totalPaise);
  });

  it('8. Enforces completed-order immutability: post-completion order editing helpers are absent', () => {
    expect('updateHistoricalOrder' in orderHistoryModule).toBe(false);
    expect('addItemToHistoricalOrder' in orderHistoryModule).toBe(false);
    expect('updateHistoricalOrderItemQuantity' in orderHistoryModule).toBe(false);
    expect('removeHistoricalOrderItem' in orderHistoryModule).toBe(false);
    expect('applyHistoricalOrderDiscount' in orderHistoryModule).toBe(false);
  });

  it('9. Preserves original payment method, amount, timestamp, and cash details on completed orders', () => {
    let order = createNewPosOrder('#001');
    order = addItemToOrder(order, {
      productId: 'p1',
      productName: 'Original Item',
      unitPricePaise: 10000,
    });
    order = completeOrderPayment(order, 'CASH', 20000, 9500);
    const initialCompletedAt = order.completedAt;
    const initialTotal = order.totalPaise;
    addOrderToHistory(order);

    const [savedOrder] = loadOrderHistory();

    expect(savedOrder.paymentMethod).toBe('CASH');
    expect(savedOrder.tenderedPaise).toBe(20000);
    expect(savedOrder.changePaise).toBe(9500);
    expect(savedOrder.completedAt).toBe(initialCompletedAt);
    expect(savedOrder.originalPayment).toBeDefined();
    expect(savedOrder.originalPayment?.totalPaise).toBe(initialTotal);
    expect(savedOrder.originalPayment?.method).toBe('CASH');
    expect(savedOrder.originalPayment?.paidAt).toBe(initialCompletedAt);
  });

  it('10. Reports payment discrepancies without any refund status or refund workflow', () => {
    let order = createNewPosOrder('#001');
    order = addItemToOrder(order, { productId: 'p1', productName: 'Item 1', unitPricePaise: 10000 });
    order = completeOrderPayment(order, 'CARD');
    addOrderToHistory(order);

    // Initial state: exact match
    const initialDiff = calculatePaymentDifference(order);
    expect(initialDiff.status).toBe('exact');
    expect(initialDiff.differencePaise).toBe(0);

    // Underpaid discrepancy (total > originalPayment.totalPaise)
    const underpaidDiff = calculatePaymentDifference({
      ...order,
      totalPaise: order.totalPaise + 1500,
    });
    expect(underpaidDiff.status).toBe('due');
    expect(underpaidDiff.differencePaise).toBe(1500);

    // Overpaid discrepancy (total < originalPayment.totalPaise): reports 'overpaid', never 'refund'
    const overpaidDiff = calculatePaymentDifference({
      ...order,
      totalPaise: order.totalPaise - 1000,
    });
    expect(overpaidDiff.status).toBe('overpaid');
    expect(overpaidDiff.status).not.toBe('refund');
    expect(overpaidDiff.differencePaise).toBe(-1000);
  });

  it('11. Structurally classifies legacy non-UUID orders without ever misclassifying valid UUID offline orders', () => {
    const legacyIds = ['ord_8_f96hg', 'ord_1_x7vy5', 'ord_1_pqtrp', 'ord_3_lucyk'];
    const base = completeOrderPayment(
      addItemToOrder(createNewPosOrder('#001'), {
        productId: 'gelato-classic-vanilla',
        productName: 'Classic Vanilla',
        unitPricePaise: 16900,
      }),
      'CASH'
    );

    for (const id of legacyIds) {
      expect(isValidUUID(id)).toBe(false);
      // Even if syncStatus is undefined, LOCAL_ONLY, previously corrupted to SYNC_FAILED, or falsely SYNCED
      for (const status of [undefined, 'LOCAL_ONLY', 'SYNC_FAILED', 'SYNCED'] as const) {
        const legacyOrder: PosOrder = { ...base, id, syncStatus: status };
        expect(isLegacyLocalOnlyOrder(legacyOrder)).toBe(true);
        expect(classifyLocalOrderSyncStatus(legacyOrder)).toBe('LEGACY_LOCAL_ONLY');
        expect(normalizeLocalOrderSyncStatus(legacyOrder).syncStatus).toBe('LEGACY_LOCAL_ONLY');
        expect(isActionableUnsyncedOrder(legacyOrder)).toBe(false);
        expect(isAutoRetryableOfflineOrder(legacyOrder)).toBe(false);
        expect(isOrderFinalizedForReporting(normalizeLocalOrderSyncStatus(legacyOrder))).toBe(false);
      }
    }

    // Valid UUID offline orders (even very old or without billingSessionId) are NEVER classified as legacy
    const oldUuidOrder: PosOrder = {
      ...base,
      id: '11111111-1111-4111-8111-111111111111',
      createdAt: '2025-01-01T10:00:00.000Z',
      completedAt: '2025-01-01T10:00:00.000Z',
      billingSessionId: null,
      terminalId: null,
    };
    expect(isValidUUID(oldUuidOrder.id)).toBe(true);
    expect(isLegacyLocalOnlyOrder(oldUuidOrder)).toBe(false);

    expect(classifyLocalOrderSyncStatus({ ...oldUuidOrder, syncStatus: 'PENDING_SYNC' })).toBe('PENDING_SYNC');
    expect(isActionableUnsyncedOrder({ ...oldUuidOrder, syncStatus: 'PENDING_SYNC' })).toBe(true);
    expect(isAutoRetryableOfflineOrder({ ...oldUuidOrder, syncStatus: 'PENDING_SYNC' })).toBe(true);

    expect(
      classifyLocalOrderSyncStatus({ ...oldUuidOrder, syncStatus: 'SYNC_FAILED', syncErrorKind: 'network' })
    ).toBe('SYNC_FAILED');
    expect(
      isAutoRetryableOfflineOrder({ ...oldUuidOrder, syncStatus: 'SYNC_FAILED', syncErrorKind: 'network' })
    ).toBe(true);
    expect(
      isAutoRetryableOfflineOrder({ ...oldUuidOrder, syncStatus: 'SYNC_FAILED', syncErrorKind: 'validation' })
    ).toBe(false);

    expect(classifyLocalOrderSyncStatus({ ...oldUuidOrder, syncStatus: 'PENDING_OWNER_REVIEW' })).toBe(
      'PENDING_OWNER_REVIEW'
    );
    expect(isActionableUnsyncedOrder({ ...oldUuidOrder, syncStatus: 'PENDING_OWNER_REVIEW' })).toBe(false);

    expect(classifyLocalOrderSyncStatus({ ...oldUuidOrder, syncStatus: 'REJECTED' })).toBe('REJECTED');
    expect(isActionableUnsyncedOrder({ ...oldUuidOrder, syncStatus: 'REJECTED' })).toBe(false);

    expect(classifyLocalOrderSyncStatus({ ...oldUuidOrder, syncStatus: undefined })).toBe('LOCAL_ONLY');
    expect(isActionableUnsyncedOrder({ ...oldUuidOrder, syncStatus: undefined })).toBe(true);
  });

  it('12. Guards history status mutators against modifying legacy non-UUID records', () => {
    const base = completeOrderPayment(
      addItemToOrder(createNewPosOrder('#008'), {
        productId: 'gelato-classic-vanilla',
        productName: 'Classic Vanilla',
        unitPricePaise: 16900,
      }),
      'CASH'
    );
    const legacyRecord: PosOrder = { ...base, id: 'ord_8_f96hg', syncStatus: undefined };
    addOrderToHistory(legacyRecord);

    markOrderSyncedInHistory('ord_8_f96hg', { token_terminal: 'T1', token_seq: 99 });
    markOrderSyncFailedInHistory('ord_8_f96hg', 'Should not mutate', 'validation');
    markOrderPendingOwnerReviewInHistory('ord_8_f96hg');
    markOrderRejectedInHistory('ord_8_f96hg', 'Should not mutate');

    const stored = loadOrderHistory();
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe('ord_8_f96hg');
    expect(stored[0].syncStatus).toBeUndefined();
    expect(stored[0].token).toBe('#008');
  });

  it('13. mergeDatabaseAndLocalOrders reconciles all 6 states and preserves cached orders on DB fetch failure', () => {
    const mkOrder = (id: string, token: string, completedAt: string, syncStatus?: PosOrder['syncStatus']): PosOrder => ({
      ...completeOrderPayment(
        addItemToOrder(createNewPosOrder(token), {
          productId: 'p1',
          productName: 'Gelato',
          unitPricePaise: 10000,
        }),
        'CASH',
        undefined,
        undefined,
        completedAt
      ),
      id,
      syncStatus,
    });

    const dbConfirmed = mkOrder('11111111-1111-4111-8111-111111111101', 'T1-008', '2026-12-03T10:00:00Z', 'SYNCED');
    const localStaleSynced = mkOrder('11111111-1111-4111-8111-111111111102', 'T1-002', '2026-12-02T10:00:00Z', 'SYNCED');
    const pendingSync = mkOrder('11111111-1111-4111-8111-111111111103', '#003', '2026-12-03T10:01:00Z', 'PENDING_SYNC');
    const syncFailed = mkOrder('11111111-1111-4111-8111-111111111104', '#004', '2026-12-03T10:02:00Z', 'SYNC_FAILED');
    const pendingReview = mkOrder(
      '11111111-1111-4111-8111-111111111105',
      '#005',
      '2026-12-03T10:03:00Z',
      'PENDING_OWNER_REVIEW'
    );
    const rejected = mkOrder('11111111-1111-4111-8111-111111111106', '#006', '2026-12-03T10:04:00Z', 'REJECTED');
    const legacy = mkOrder('ord_8_f96hg', '#008', '2026-11-08T10:00:00Z', undefined);

    // Authoritative DB snapshot succeeded
    const mergedLive = mergeDatabaseAndLocalOrders(
      [dbConfirmed],
      [
        { ...dbConfirmed, token: '#008', syncStatus: 'PENDING_OWNER_REVIEW' }, // same UUID promoted by DB
        localStaleSynced,
        pendingSync,
        syncFailed,
        pendingReview,
        rejected,
        legacy,
      ],
      { dbFetchSucceeded: true }
    );

    expect(mergedLive.map((o) => o.id)).toContain(dbConfirmed.id);
    expect(mergedLive.find((o) => o.id === dbConfirmed.id)?.syncStatus).toBe('SYNCED');
    expect(mergedLive.find((o) => o.id === dbConfirmed.id)?.token).toBe('T1-008');
    // Stale local SYNCED absent from non-empty authoritative DB snapshot is omitted from view
    expect(mergedLive.find((o) => o.id === localStaleSynced.id)).toBeUndefined();
    // All 5 non-SYNCED states are strictly preserved
    expect(mergedLive.find((o) => o.id === pendingSync.id)?.syncStatus).toBe('PENDING_SYNC');
    expect(mergedLive.find((o) => o.id === syncFailed.id)?.syncStatus).toBe('SYNC_FAILED');
    expect(mergedLive.find((o) => o.id === pendingReview.id)?.syncStatus).toBe('PENDING_OWNER_REVIEW');
    expect(mergedLive.find((o) => o.id === rejected.id)?.syncStatus).toBe('REJECTED');
    expect(mergedLive.find((o) => o.id === legacy.id)?.syncStatus).toBe('LEGACY_LOCAL_ONLY');

    // DB fetch failure preserves cached SYNCED local orders too
    const mergedOffline = mergeDatabaseAndLocalOrders(
      [],
      [localStaleSynced, pendingSync, syncFailed, pendingReview, rejected, legacy],
      { dbFetchSucceeded: false }
    );
    expect(mergedOffline).toHaveLength(6);
    expect(mergedOffline.find((o) => o.id === localStaleSynced.id)?.syncStatus).toBe('SYNCED');
    expect(mergedOffline.find((o) => o.id === pendingSync.id)?.syncStatus).toBe('PENDING_SYNC');
    expect(mergedOffline.find((o) => o.id === legacy.id)?.syncStatus).toBe('LEGACY_LOCAL_ONLY');
  });

  it('14. reconcileConfirmedDatabaseOrdersInHistory promotes only DB-confirmed UUIDs and never deletes local records', () => {
    const mkOrder = (id: string, token: string, syncStatus?: PosOrder['syncStatus']): PosOrder => ({
      ...completeOrderPayment(
        addItemToOrder(createNewPosOrder(token), {
          productId: 'p1',
          productName: 'Gelato',
          unitPricePaise: 16900,
        }),
        'CASH'
      ),
      id,
      syncStatus,
    });

    const approvedUuid = '22222222-2222-4222-8222-222222222201';
    const stillFailedUuid = '22222222-2222-4222-8222-222222222202';
    const rejectedUuid = '22222222-2222-4222-8222-222222222203';

    addOrderToHistory(mkOrder(approvedUuid, '#010', 'PENDING_OWNER_REVIEW'));
    addOrderToHistory(mkOrder(stillFailedUuid, '#011', 'SYNC_FAILED'));
    addOrderToHistory(mkOrder(rejectedUuid, '#012', 'REJECTED'));
    addOrderToHistory(mkOrder('ord_8_f96hg', '#008', undefined));
    addOrderToHistory(mkOrder('ord_1_x7vy5', '#001', 'LOCAL_ONLY'));

    const dbConfirmed: PosOrder = {
      ...mkOrder(approvedUuid, 'T1-010', 'SYNCED'),
      businessDate: '2026-12-03',
    };

    const reconciled = reconcileConfirmedDatabaseOrdersInHistory([dbConfirmed]);
    expect(reconciled).toHaveLength(5);

    const persisted = loadOrderHistory();
    expect(persisted).toHaveLength(5);
    expect(persisted.find((o) => o.id === approvedUuid)?.syncStatus).toBe('SYNCED');
    expect(persisted.find((o) => o.id === approvedUuid)?.token).toBe('T1-010');
    expect(persisted.find((o) => o.id === stillFailedUuid)?.syncStatus).toBe('SYNC_FAILED');
    expect(persisted.find((o) => o.id === rejectedUuid)?.syncStatus).toBe('REJECTED');
    // Legacy records are preserved verbatim and untouched
    expect(persisted.find((o) => o.id === 'ord_8_f96hg')).toBeDefined();
    expect(persisted.find((o) => o.id === 'ord_1_x7vy5')).toBeDefined();
  });
});
