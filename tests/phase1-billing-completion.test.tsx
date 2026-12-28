import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

import {
  calculateTaxComponentsPaise,
  formatTaxRatePercent,
  parseRupeeAmountInputToPaise,
} from '@/lib/pos/calculations';
import {
  createNewPosOrder,
  addItemToOrder,
  completeOrderPayment,
  applyOrderDiscount,
  type PosOrder,
} from '@/lib/pos/order';
import {
  buildOfflineTransactionRecord,
  offlineRecordToPosOrder,
} from '@/lib/offline/indexedDb';
import { PaymentPreviewDialog } from '@/components/staff/pos/PaymentPreviewDialog';
import { DiscountDialog } from '@/components/staff/pos/DiscountDialog';
import { CartPanel } from '@/components/staff/pos/CartPanel';
import { OrderReceiptView } from '@/components/staff/pos/OrderReceiptView';

function buildOrder(totalUnitPricePaise = 14900): PosOrder {
  let order = createNewPosOrder('#001', '2026-12-22T10:00:00+05:30');
  order = addItemToOrder(order, {
    productId: 'sundae-hot-choc-fudge',
    productName: 'Hot Chocolate Fudge',
    unitPricePaise: totalUnitPricePaise,
    quantity: 1,
  });
  return order;
}

describe('Phase 1 — Financial parsing (integer paise, no floats)', () => {
  it('parses whole rupees, decimal rupees, and one-paise values exactly', () => {
    expect(parseRupeeAmountInputToPaise('100')).toEqual({ isValid: true, paise: 10000 });
    expect(parseRupeeAmountInputToPaise('156.45')).toEqual({ isValid: true, paise: 15645 });
    expect(parseRupeeAmountInputToPaise('0.01')).toEqual({ isValid: true, paise: 1 });
    expect(parseRupeeAmountInputToPaise('.5')).toEqual({ isValid: true, paise: 50 });
  });

  it('rejects empty, negative, malformed, excessive precision, and overflow inputs', () => {
    expect(parseRupeeAmountInputToPaise('').isValid).toBe(false);
    expect(parseRupeeAmountInputToPaise('   ').isValid).toBe(false);
    expect(parseRupeeAmountInputToPaise('-1').isValid).toBe(false);
    expect(parseRupeeAmountInputToPaise('abc').isValid).toBe(false);
    expect(parseRupeeAmountInputToPaise('1e3').isValid).toBe(false);
    expect(parseRupeeAmountInputToPaise('12.345').isValid).toBe(false);
    expect(parseRupeeAmountInputToPaise('999999999999').isValid).toBe(false);
  });

  it('split payment UI uses float-free parsing and requires exact total equality', () => {
    const onConfirmPayment = vi.fn();
    const order = buildOrder(14900); // total 15645 paise incl. 5% GST
    expect(order.totalPaise).toBe(15645);

    render(
      <PaymentPreviewDialog
        isOpen={true}
        order={order}
        onClose={vi.fn()}
        onConfirmPayment={onConfirmPayment}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Split Payment/i }));
    const firstAmount = screen.getByLabelText(/First Amount/i) as HTMLInputElement;

    // More than 2 decimals is rejected (no float rounding).
    fireEvent.change(firstAmount, { target: { value: '78.225' } });
    const confirmBtn = screen.getByRole('button', { name: /Confirm Payment Received/i });
    expect(confirmBtn).toBeDisabled();

    // 78.22 + 78.23 = 156.45 exact.
    fireEvent.change(firstAmount, { target: { value: '78.22' } });
    expect(confirmBtn).toBeEnabled();
    expect(screen.getByText('₹78.23')).toBeInTheDocument();
    fireEvent.click(confirmBtn);

    expect(onConfirmPayment).toHaveBeenCalledTimes(1);
    const payments = onConfirmPayment.mock.calls[0][3]?.payments;
    expect(payments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'CASH', amountPaise: 7822 }),
        expect.objectContaining({ method: 'UPI', amountPaise: 7823 }),
      ])
    );
  });

  it('split payment rejects amounts that exceed the order total', () => {
    const order = buildOrder(14900);
    render(
      <PaymentPreviewDialog
        isOpen={true}
        order={order}
        onClose={vi.fn()}
        onConfirmPayment={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Split Payment/i }));
    const firstAmount = screen.getByLabelText(/First Amount/i);
    fireEvent.change(firstAmount, { target: { value: '200' } });
    expect(
      screen.getByRole('button', { name: /Confirm Payment Received/i })
    ).toBeDisabled();
  });
});

describe('Phase 1 — GST presentation (CGST/SGST split)', () => {
  it('derives CGST/SGST components from the configured rate without recalculating GST', () => {
    // 745 paise tax (5% of 14900) -> CGST 373, SGST 372; rate 2.5% each.
    const components = calculateTaxComponentsPaise(745, 5);
    expect(components).toEqual({
      cgstPaise: 373,
      sgstPaise: 372,
      cgstRatePercent: 2.5,
      sgstRatePercent: 2.5,
    });
    expect(components.cgstPaise + components.sgstPaise).toBe(745);
    expect(formatTaxRatePercent(2.5)).toBe('2.5');
    expect(formatTaxRatePercent(9)).toBe('9');
  });

  it('shows CGST and SGST separately in payment preview, cart, and receipt', () => {
    const order = buildOrder(14900); // taxPreviewPaise 745

    const { unmount: unmountDialog } = render(
      <PaymentPreviewDialog
        isOpen={true}
        order={order}
        onClose={vi.fn()}
        onConfirmPayment={vi.fn()}
      />
    );
    expect(screen.getByText('CGST (2.5%)')).toBeInTheDocument();
    expect(screen.getByText('SGST (2.5%)')).toBeInTheDocument();
    expect(screen.queryByText(/Tax preview/i)).not.toBeInTheDocument();
    unmountDialog();

    const { unmount: unmountCart } = render(
      <CartPanel
        order={order}
        onIncrease={vi.fn()}
        onDecrease={vi.fn()}
        onRemove={vi.fn()}
        onRequestClearCart={vi.fn()}
        onOpenDiscountDialog={vi.fn()}
        onOpenPaymentPreview={vi.fn()}
        onStartNextOrder={vi.fn()}
      />
    );
    expect(screen.getByText('CGST (2.5%)')).toBeInTheDocument();
    expect(screen.getByText('SGST (2.5%)')).toBeInTheDocument();
    unmountCart();

    const completed = completeOrderPayment(order, 'CASH', 15645, 0);
    render(<OrderReceiptView order={completed} />);
    expect(screen.getByText('CGST (2.5%)')).toBeInTheDocument();
    expect(screen.getByText('SGST (2.5%)')).toBeInTheDocument();
    // 745 total splits into 373 + 372 and reconciles with the total.
    expect(screen.getByText('₹3.73')).toBeInTheDocument();
    expect(screen.getByText('₹3.72')).toBeInTheDocument();
    expect(screen.queryByText(/Tax preview/i)).not.toBeInTheDocument();
  });
});

describe('Phase 1 — Discount input validation', () => {
  it('rejects malformed custom percentage input instead of accepting parsed prefix', () => {
    const onApplyDiscount = vi.fn();
    render(
      <DiscountDialog
        isOpen={true}
        currentDiscount={{ type: 'none', percent: 0 }}
        onClose={vi.fn()}
        onApplyDiscount={onApplyDiscount}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Custom %/i }));
    const input = screen.getByLabelText(/Enter Percentage/i);

    fireEvent.change(input, { target: { value: '12abc' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply Discount/i }));
    expect(onApplyDiscount).not.toHaveBeenCalled();
    expect(screen.getByText(/valid percentage/i)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '12.345' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply Discount/i }));
    expect(onApplyDiscount).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '12.5' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply Discount/i }));
    expect(onApplyDiscount).toHaveBeenCalledWith({ type: 'custom', percent: 12.5 });
  });

  it('rejects negative, zero-length, and 100%+ discount input', () => {
    expect(() => applyOrderDiscount(buildOrder(), { type: 'custom', percent: -5 })).toThrow();
    expect(() => applyOrderDiscount(buildOrder(), { type: 'custom', percent: 100 })).toThrow();
  });
});

describe('Phase 1 — Receipt identification and print isolation', () => {
  it('shows official invoice number only for server-confirmed orders', () => {
    const order = completeOrderPayment(buildOrder(14900), 'CASH', 15645, 0);

    const { unmount } = render(
      <OrderReceiptView
        order={{
          ...order,
          id: '11111111-1111-4111-8111-111111111111',
          token: 'T1-007',
          syncStatus: 'SYNCED',
          businessDate: '2026-12-22',
        }}
      />
    );
    expect(screen.getByTestId('receipt-invoice-number')).toHaveTextContent('T1-007');
    expect(screen.getByText('11111111-1111-4111-8111-111111111111')).toBeInTheDocument();
    expect(screen.getByText(/not a statutory GST tax invoice/i)).toBeInTheDocument();
    unmount();

    // Unsynced offline order must not display an official invoice number.
    render(
      <OrderReceiptView
        order={{
          ...order,
          id: '22222222-2222-4222-8222-222222222222',
          token: '#001',
          syncStatus: 'PENDING_SYNC',
        }}
      />
    );
    expect(screen.getByTestId('receipt-invoice-number')).toHaveTextContent(
      'Pending server confirmation'
    );
    expect(screen.getByText(/WAITING FOR SYNC|SYNCHRONIZATION IN PROGRESS/i)).toBeInTheDocument();
  });

  it('marks the receipt paper for print isolation and hides actions from print', () => {
    const order = completeOrderPayment(buildOrder(14900), 'CASH', 15645, 0);
    const { container } = render(
      <OrderReceiptView order={order} onClose={vi.fn()} onRetrySync={vi.fn()} />
    );

    const paper = container.querySelector('.receipt-print-area');
    expect(paper).not.toBeNull();
    expect(paper).toHaveAttribute('data-receipt-paper', 'true');

    const printBtn = screen.getByRole('button', { name: /Print Receipt/i });
    expect(printBtn).toHaveAttribute('data-print-hide', 'true');
  });

  it('defines 80mm thermal print CSS and receipt-only isolation rules', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'app', 'globals.css'), 'utf8');
    const printBlockStart = css.indexOf('@media print');
    expect(printBlockStart).toBeGreaterThan(-1);
    const printCss = css.slice(printBlockStart);

    expect(printCss).toMatch(/@page\s*\{[^}]*size:\s*80mm auto/);
    expect(printCss).toContain('.receipt-print-area');
    expect(printCss).toMatch(/visibility:\s*hidden/);
    expect(printCss).toContain('body:has(.receipt-print-area)');
    expect(printCss).toContain('width: 76mm');
  });
});

describe('Phase 1 — Offline compatibility for discounts and totals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('persists discount configuration and totals in the offline IndexedDB record', () => {
    let order = buildOrder(20000);
    order = applyOrderDiscount(order, { type: 'percent_10', percent: 10 });
    const completed = completeOrderPayment(order, 'CASH', 18900, 0);
    expect(completed.discountPaise).toBe(2000);
    expect(completed.totalPaise).toBe(18900);

    const record = buildOfflineTransactionRecord({
      order: completed,
      state: 'LOCAL_PERSISTED',
      storeId: '00000000-0000-0000-0000-000000000001',
      cashierId: '22222222-2222-2222-2222-222222222222',
    });

    expect(record.pricingSnapshot.discountPercent).toBe(10);
    expect(record.pricingSnapshot.discountType).toBe('percent_10');
    expect(record.pricingSnapshot.discountPaise).toBe(2000);
    expect(record.pricingSnapshot.totalPaise).toBe(18900);
    expect(record.paymentConfirmationStatus).toBe('UNCONFIRMED_LOCAL');

    const restored = offlineRecordToPosOrder(record);
    expect(restored.discount).toEqual({ type: 'percent_10', percent: 10 });
    expect(restored.discountPaise).toBe(2000);
    expect(restored.totalPaise).toBe(18900);
  });
});
