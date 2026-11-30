import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mockPush = vi.fn();
const mockReplace = vi.fn();
const mockRefresh = vi.fn();
let mockSearchParamsGet = vi.fn((_key: string) => null as string | null);

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    refresh: mockRefresh,
  }),
  useSearchParams: () => ({
    get: mockSearchParamsGet,
  }),
}));

const mockLoginOwnerAction = vi.fn();
const mockLoginStaffPinAction = vi.fn();

vi.mock('@/app/owner/login/actions', () => ({
  loginOwnerAction: (...args: any[]) => mockLoginOwnerAction(...args),
  loginStaffPinAction: (...args: any[]) => mockLoginStaffPinAction(...args),
}));

import { LoginPortal } from '@/components/auth/LoginPortal';

describe('Dual-Mode Login Portal UI (Owner Email/Password & Staff Code/PIN)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchParamsGet = vi.fn(() => null);
  });

  it('1. Switches cleanly between Owner Login and Staff Login without asking staff for email', () => {
    render(<LoginPortal defaultMode="owner" />);

    expect(screen.getByText('Owner Portal Login')).toBeInTheDocument();
    expect(screen.getByLabelText(/Owner Email Address/i)).toBeInTheDocument();

    const staffTab = screen.getByRole('tab', { name: /Staff Login/i });
    fireEvent.click(staffTab);

    expect(screen.getByText('Staff POS Login')).toBeInTheDocument();
    expect(screen.getByLabelText(/Employee Code/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Personal PIN/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Email/i)).not.toBeInTheDocument();
  });

  it('2. Defaults to Staff Login when redirect=/staff or defaultMode="staff"', () => {
    mockSearchParamsGet = vi.fn((key: string) =>
      key === 'redirect' ? '/staff' : null
    );

    render(<LoginPortal defaultMode="owner" />);
    expect(screen.getByText('Staff POS Login')).toBeInTheDocument();
    expect(screen.getByLabelText(/Employee Code/i)).toBeInTheDocument();
  });

  it('3. PIN visibility toggle and numeric sanitization work properly', () => {
    render(<LoginPortal defaultMode="staff" />);

    const pinInput = screen.getByLabelText(/Personal PIN/i) as HTMLInputElement;
    expect(pinInput.type).toBe('password');

    fireEvent.change(pinInput, { target: { value: '12ab34cd56' } });
    expect(pinInput.value).toBe('123456');

    fireEvent.click(screen.getByLabelText(/Show PIN/i));
    expect(pinInput.type).toBe('text');
    expect(screen.getByLabelText(/Hide PIN/i)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/Hide PIN/i));
    expect(pinInput.type).toBe('password');
  });

  it('4. Validates staff code and PIN length client-side before submitting', () => {
    render(<LoginPortal defaultMode="staff" />);

    const form = screen.getByRole('form', { name: /Staff Login Form/i });
    fireEvent.submit(form);
    expect(screen.getByRole('alert')).toHaveTextContent(/employee code and PIN/i);

    fireEvent.change(screen.getByLabelText(/Employee Code/i), {
      target: { value: 'c01' },
    });
    fireEvent.change(screen.getByLabelText(/Personal PIN/i), {
      target: { value: '12' },
    });
    fireEvent.submit(form);
    expect(screen.getByRole('alert')).toHaveTextContent(/4 to 8 numeric digits/i);
    expect(mockLoginStaffPinAction).not.toHaveBeenCalled();
  });

  it('5. Submits Staff Code/PIN login and redirects to /staff on success or shows generic error', async () => {
    mockLoginStaffPinAction.mockResolvedValueOnce({
      success: false,
      error: 'Invalid employee code or PIN.',
    });

    render(<LoginPortal defaultMode="staff" />);

    fireEvent.change(screen.getByLabelText(/Employee Code/i), {
      target: { value: 'c01' },
    });
    fireEvent.change(screen.getByLabelText(/Personal PIN/i), {
      target: { value: '1234' },
    });
    fireEvent.submit(screen.getByRole('form', { name: /Staff Login Form/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Invalid employee code or PIN.'
      );
    });

    mockLoginStaffPinAction.mockResolvedValueOnce({
      success: true,
      staff: {
        id: 'staff-1',
        fullName: 'Priya Sharma',
        employeeCode: 'C01',
        storeId: 'store-1',
        role: 'staff',
      },
    });

    fireEvent.submit(screen.getByRole('form', { name: /Staff Login Form/i }));

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledTimes(1);
      expect(mockReplace).toHaveBeenCalledWith('/staff');
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockRefresh).not.toHaveBeenCalled();
    });
  });

  it('6. Submits Owner Email/Password login and redirects to /owner on success', async () => {
    mockLoginOwnerAction.mockResolvedValueOnce({ success: true });

    render(<LoginPortal defaultMode="owner" />);

    fireEvent.change(screen.getByLabelText(/Owner Email Address/i), {
      target: { value: 'owner@everytimecreamery.com' },
    });
    fireEvent.change(screen.getByLabelText(/^Password/i), {
      target: { value: 'OwnerPass123!' },
    });
    fireEvent.submit(screen.getByRole('form', { name: /Owner Login Form/i }));

    await waitFor(() => {
      expect(mockLoginOwnerAction).toHaveBeenCalled();
      expect(mockReplace).toHaveBeenCalledTimes(1);
      expect(mockReplace).toHaveBeenCalledWith('/owner');
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockRefresh).not.toHaveBeenCalled();
    });
  });
});
