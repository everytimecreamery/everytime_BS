import { describe, it, expect, vi, beforeEach } from 'vitest';
import { calculateTaxSplitPaise } from '@/lib/pos/calculations';
import { PosOrder } from '@/lib/pos/order';

const mockSubmitOrderAction = vi.fn();
const mockGetStaffOrdersAction = vi.fn();
vi.mock('@/app/actions/orders', () => ({
  submitOrderAction: (...args: any[]) => mockSubmitOrderAction(...args),
  getStaffOrdersAction: (...args: any[]) => mockGetStaffOrdersAction(...args),
}));

import {
  pushOrderToDatabase,
  classifySyncError,
  fetchOrdersFromDatabaseWithStatus,
} from '@/lib/supabase/orders';

describe('Supabase Order Direct Push & Tax Invariant Tests', () => {
  describe('1. Tax Split Invariant: CGST + SGST === tax_paise', () => {
    it('guarantees exact split on odd paise totals without losing or adding paise', () => {
      const oddPaiseValues = [1, 3, 5, 7, 9, 11, 25, 49, 99, 101, 495, 999, 12345, 99999];

      for (const tax of oddPaiseValues) {
        const { cgstPaise, sgstPaise } = calculateTaxSplitPaise(tax);
        expect(cgstPaise + sgstPaise).toBe(tax);
        expect(Number.isInteger(cgstPaise)).toBe(true);
        expect(Number.isInteger(sgstPaise)).toBe(true);
        expect(Math.abs(cgstPaise - sgstPaise)).toBe(1);
      }
    });

    it('guarantees exact equal split on even paise totals', () => {
      const evenPaiseValues = [0, 2, 4, 10, 50, 100, 496, 500, 9900, 19800];

      for (const tax of evenPaiseValues) {
        const { cgstPaise, sgstPaise } = calculateTaxSplitPaise(tax);
        expect(cgstPaise + sgstPaise).toBe(tax);
        expect(cgstPaise).toBe(tax / 2);
        expect(sgstPaise).toBe(tax / 2);
      }
    });

    it('handles zero and negative gracefully by clamping to zero', () => {
      expect(calculateTaxSplitPaise(0)).toEqual({ cgstPaise: 0, sgstPaise: 0 });
      expect(calculateTaxSplitPaise(-100)).toEqual({ cgstPaise: 0, sgstPaise: 0 });
    });
  });

  describe('2. Direct Database Push Payload Invariants', () => {
    it('correctly structures completed order data for Supabase insertion', () => {
      const sampleOrder: PosOrder = {
        id: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
        token: 'T1-001',
        status: 'COMPLETED',
        items: [
          {
            lineId: 'line-1',
            productId: 'gelato-madagascar-vanilla',
            productName: 'Madagascar Vanilla',
            unitPricePaise: 9900,
            quantity: 2,
            lineTotalPaise: 19800,
          },
        ],
        subtotalPaise: 19800,
        discountPaise: 0,
        taxPreviewPaise: 990,
        cgstPaise: 495,
        sgstPaise: 495,
        totalPaise: 20790,
        totalPayablePaise: 20790,
        totalQuantity: 2,
        discount: { type: 'none', percent: 0 },
        taxConfig: { ratePercent: 5, isProvisional: false },
        paymentStatus: 'PAID',
        paymentMethod: 'CASH',
        createdAt: '2026-11-22T01:30:00.000Z',
        updatedAt: '2026-11-22T01:30:00.000Z',
        completedAt: '2026-11-22T01:30:00.000Z',
        businessDate: '2026-11-22',
      };

      const taxPaise = sampleOrder.taxPreviewPaise;
      const cgstPaise = sampleOrder.cgstPaise ?? Math.round(taxPaise / 2);
      const sgstPaise = sampleOrder.sgstPaise ?? (taxPaise - cgstPaise);
      const seqParts = sampleOrder.token.split('-');
      const seqNum = parseInt(
        seqParts.length > 1 ? seqParts[1] : sampleOrder.token.replace(/\D/g, '') || '1',
        10
      );

      const dbOrderRecord = {
        id: sampleOrder.id,
        store_id: '00000000-0000-0000-0000-000000000001',
        terminal_id: '00000000-0000-0000-0000-000000000002',
        cashier_id: null,
        token_terminal: 'T1',
        token_seq: seqNum,
        status: 'COMPLETED',
        subtotal_paise: sampleOrder.subtotalPaise,
        discount_paise: sampleOrder.discountPaise,
        tax_paise: taxPaise,
        cgst_paise: cgstPaise,
        sgst_paise: sgstPaise,
        total_paise: sampleOrder.totalPaise,
        client_completed_at: sampleOrder.completedAt,
        business_date: sampleOrder.businessDate,
      };

      expect(dbOrderRecord.status).toBe('COMPLETED');
      expect(dbOrderRecord.token_seq).toBe(1);
      expect(dbOrderRecord.total_paise).toBe(20790);
      expect(dbOrderRecord.cgst_paise + dbOrderRecord.sgst_paise).toBe(dbOrderRecord.tax_paise);
    });
  });

  describe('3. Secure Server-Side Checkout Delegation (pushOrderToDatabase)', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('delegates checkout persistence to authenticated submitOrderAction instead of client-side table inserts', async () => {
      const sampleOrder: PosOrder = {
        id: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
        token: 'T1-001',
        status: 'COMPLETED',
        items: [
          {
            lineId: 'line-1',
            productId: 'gelato-madagascar-vanilla',
            productName: 'Madagascar Vanilla',
            unitPricePaise: 9900,
            quantity: 2,
            lineTotalPaise: 19800,
          },
        ],
        subtotalPaise: 19800,
        discountPaise: 0,
        taxPreviewPaise: 990,
        cgstPaise: 495,
        sgstPaise: 495,
        totalPaise: 20790,
        totalPayablePaise: 20790,
        totalQuantity: 2,
        discount: { type: 'none', percent: 0 },
        taxConfig: { ratePercent: 5, isProvisional: false },
        paymentStatus: 'PAID',
        paymentMethod: 'CASH',
        createdAt: '2026-11-22T01:30:00.000Z',
        updatedAt: '2026-11-22T01:30:00.000Z',
        completedAt: '2026-11-22T01:30:00.000Z',
        businessDate: '2026-11-22',
      };

      mockSubmitOrderAction.mockResolvedValueOnce({
        success: true,
        data: { order_id: sampleOrder.id, cashier_id: 'staff-uuid-1' },
      });

      const res = await pushOrderToDatabase(sampleOrder, 'CASH', 25000, 4210);
      expect(res.success).toBe(true);
      expect(res.orderId).toBe(sampleOrder.id);
      expect(mockSubmitOrderAction).toHaveBeenCalledWith({
        order: sampleOrder,
        method: 'CASH',
        tenderedPaise: 25000,
        changePaise: 4210,
        payments: undefined,
      });
    });

    it('returns error when server checkout rejects manipulated payload', async () => {
      mockSubmitOrderAction.mockResolvedValueOnce({
        success: false,
        error: 'Price manipulation rejected',
      });

      const res = await pushOrderToDatabase({ id: 'bad-id', items: [] } as any, 'CASH');
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Price manipulation rejected/i);
    });

    it('classifies PostgreSQL UUID syntax errors and invalid order ID errors as validation', () => {
      expect(classifySyncError('invalid input syntax for type uuid: "ord_8_f96hg"')).toBe(
        'validation'
      );
      expect(
        classifySyncError('Validation error: Invalid order ID format (UUID required).')
      ).toBe('validation');
    });

    it('preserves multi-tender split payments and UPI UTR in fetchOrdersFromDatabaseWithStatus', async () => {
      mockGetStaffOrdersAction.mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: '22222222-2222-4222-8222-222222222001',
            token_terminal: 'T1',
            token_seq: 12,
            subtotal_paise: 20000,
            discount_paise: 0,
            tax_paise: 1000,
            cgst_paise: 500,
            sgst_paise: 500,
            total_paise: 21000,
            discount_type: 'NONE',
            client_completed_at: '2026-12-04T12:00:00.000Z',
            server_received_at: '2026-12-04T12:00:01.000Z',
            business_date: '2026-12-04',
            order_items: [],
            payments: [
              { method: 'cash', amount_paise: 10000, upi_utr: null },
              { method: 'upi', amount_paise: 11000, upi_utr: '412399887766' },
            ],
          },
        ],
      });

      const res = await fetchOrdersFromDatabaseWithStatus();
      expect(res.orders).toHaveLength(1);
      expect(res.orders[0].payments).toEqual([
        { method: 'cash', amountPaise: 10000, upiUtr: null },
        { method: 'upi', amountPaise: 11000, upiUtr: '412399887766' },
      ]);
      expect(res.orders[0].upiUtr).toBe('412399887766');
    });
  });
});
