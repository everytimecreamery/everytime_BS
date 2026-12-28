/**
 * Phase 3.2.2 — Task 2.3b
 *
 * Focused UI coverage for StaffPinSignOutButton:
 * - Duplicate clicks in the same tick send only one logout request.
 * - Failure shows the error alert, keeps the button usable, and allows retry.
 * - A successful logout leaves the control in its pending state while navigation runs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const mockPerformStaffLogout = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth/staffLogoutClient', () => ({
  performStaffLogoutWithCacheClear: mockPerformStaffLogout,
}));

import { StaffPinSignOutButton } from '@/components/staff/pos/StaffPinSignOutButton';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('StaffPinSignOutButton', () => {
  it('ignores duplicate clicks while a logout is already in flight', async () => {
    let resolveLogout: (value: { success: true; billingStopped: true }) => void = () => {};
    mockPerformStaffLogout.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLogout = resolve;
        })
    );

    render(<StaffPinSignOutButton />);
    const button = screen.getByRole('button', { name: 'Sign out of Staff POS' });

    // Two clicks in the same tick before React flushes state/disabled.
    fireEvent.click(button);
    fireEvent.click(button);

    expect(mockPerformStaffLogout).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();

    resolveLogout({ success: true, billingStopped: true });
    await waitFor(() => expect(button).toBeDisabled());
    expect(mockPerformStaffLogout).toHaveBeenCalledTimes(1);
  });

  it('shows the failure message, re-enables the control, and allows a successful retry', async () => {
    mockPerformStaffLogout
      .mockResolvedValueOnce({ success: false, error: 'Atomic logout failed. Try again.' })
      .mockResolvedValueOnce({ success: true, billingStopped: true });

    render(<StaffPinSignOutButton />);
    const button = screen.getByRole('button', { name: 'Sign out of Staff POS' });

    fireEvent.click(button);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Atomic logout failed. Try again.');
    await waitFor(() => expect(button).toBeEnabled());

    fireEvent.click(button);
    await waitFor(() => expect(mockPerformStaffLogout).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(button).toBeDisabled());
  });

  it('falls back to the standard failure message when the result has no error text', async () => {
    mockPerformStaffLogout.mockResolvedValueOnce({ success: false });

    render(<StaffPinSignOutButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out of Staff POS' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Failed to sign out. Please try again.');
  });
});

// Keep React Testing Library cleanup deterministic between tests.
afterEach(() => cleanup());
