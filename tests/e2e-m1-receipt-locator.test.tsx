import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('@/lib/supabase/orders', () => ({
  fetchOrdersFromDatabaseWithStatus: vi.fn(async () => ({ orders: [] })),
}));

import { OrderHistoryModal } from '@/components/staff/pos/OrderHistoryModal';
import { clearOrderHistory, addOrderToHistory } from '@/lib/pos/orderHistory';
import {
  createNewPosOrder,
  addItemToOrder,
  completeOrderPayment,
  type PosOrder,
} from '@/lib/pos/order';

function buildOrder(params: {
  id: string;
  token: string;
  productName: string;
  unitPricePaise: number;
  completedAt: string;
}): PosOrder {
  const base = createNewPosOrder(params.token);
  const withItem = addItemToOrder(base, {
    productId: `product-${params.id}`,
    productName: params.productName,
    unitPricePaise: params.unitPricePaise,
  });
  return {
    ...completeOrderPayment(
      withItem,
      'CASH',
      undefined,
      undefined,
      params.completedAt
    ),
    id: params.id,
    syncStatus: 'SYNCED',
  };
}

describe('M1 order history receipt locator identity', () => {
  beforeEach(() => {
    clearOrderHistory();
    localStorage.clear();
  });

  afterEach(() => {
    clearOrderHistory();
    localStorage.clear();
  });

  it('keeps duplicate tokens across business dates distinct and opens the receipt for the exact order row', async () => {
    const dayOneId = '11111111-1111-4111-8111-111111111111';
    const dayTwoId = '22222222-2222-4222-8222-222222222222';

    addOrderToHistory(
      buildOrder({
        id: dayOneId,
        token: 'T1-001',
        productName: 'Classic Vanilla',
        unitPricePaise: 16900,
        completedAt: '2026-12-14T10:15:00.000Z',
      })
    );
    addOrderToHistory(
      buildOrder({
        id: dayTwoId,
        token: 'T1-001',
        productName: 'Hot Chocolate Fudge',
        unitPricePaise: 14900,
        completedAt: '2026-12-15T11:30:00.000Z',
      })
    );

    render(<OrderHistoryModal isOpen onClose={vi.fn()} />);
    const history = screen.getByRole('dialog', { name: 'Order History' });

    await waitFor(() => {
      expect(within(history).getByText(/Classic Vanilla/)).toBeInTheDocument();
      expect(within(history).getByText(/Hot Chocolate Fudge/)).toBeInTheDocument();
    });

    // The token-only accessible name is deliberately ambiguous across dates.
    expect(
      within(history).getAllByRole('button', { name: 'View receipt for order T1-001' })
    ).toHaveLength(2);

    const dayOneRow = history.querySelector(`[data-order-id="${dayOneId}"]`);
    const dayTwoRow = history.querySelector(`[data-order-id="${dayTwoId}"]`);
    expect(dayOneRow).not.toBeNull();
    expect(dayTwoRow).not.toBeNull();
    expect(dayOneRow).not.toBe(dayTwoRow);

    fireEvent.click(
      within(dayOneRow as HTMLElement).getByRole('button', {
        name: 'View receipt for order T1-001',
      })
    );

    expect(
      history.querySelector(
        `[aria-label="Historical Receipt Order T1-001"][data-order-id="${dayOneId}"]`
      )
    ).not.toBeNull();
    expect(within(history).getByText(/Classic Vanilla/)).toBeInTheDocument();
    expect(within(history).queryByText(/Hot Chocolate Fudge/)).not.toBeInTheDocument();

    fireEvent.click(
      within(history).getByRole('button', { name: 'Back to Order History' })
    );

    const dayTwoRowAgain = history.querySelector(`[data-order-id="${dayTwoId}"]`);
    expect(dayTwoRowAgain).not.toBeNull();
    fireEvent.click(
      within(dayTwoRowAgain as HTMLElement).getByRole('button', {
        name: 'View receipt for order T1-001',
      })
    );

    expect(
      history.querySelector(
        `[aria-label="Historical Receipt Order T1-001"][data-order-id="${dayTwoId}"]`
      )
    ).not.toBeNull();
    expect(within(history).getByText(/Hot Chocolate Fudge/)).toBeInTheDocument();
    expect(within(history).queryByText(/Classic Vanilla/)).not.toBeInTheDocument();
  });
});
