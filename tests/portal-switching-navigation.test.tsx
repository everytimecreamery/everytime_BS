import React, { Activity } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';

const mockPush = vi.fn();
const mockReplace = vi.fn();
const mockRefresh = vi.fn();
let currentSearchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    refresh: mockRefresh,
  }),
  useSearchParams: () => ({
    get: (key: string) => currentSearchParams.get(key),
  }),
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    prefetch,
    children,
    ...rest
  }: {
    href: string;
    prefetch?: boolean;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a
      href={href}
      data-prefetch={prefetch === undefined ? 'default' : String(prefetch)}
      {...rest}
    >
      {children}
    </a>
  ),
}));

const mockLoginOwnerAction = vi.fn();
const mockLoginStaffPinAction = vi.fn();
const mockLogoutOwnerAction = vi.fn();
const mockLogoutStaffAction = vi.fn();

vi.mock('@/app/owner/login/actions', () => ({
  loginOwnerAction: (...args: unknown[]) => mockLoginOwnerAction(...args),
  loginStaffPinAction: (...args: unknown[]) => mockLoginStaffPinAction(...args),
  logoutOwnerAction: (...args: unknown[]) => mockLogoutOwnerAction(...args),
  logoutStaffAction: (...args: unknown[]) => mockLogoutStaffAction(...args),
}));

import { LoginPortal } from '@/components/auth/LoginPortal';
import { OwnerSidebar } from '@/components/owner/OwnerSidebar';
import { PosHeader } from '@/components/staff/pos/PosHeader';
import HomePage from '@/app/page';

describe('Portal Switching Navigation & Loading-State Cleanup Regression Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentSearchParams = new URLSearchParams();
  });

  it('1. Cleans up Redirecting state and secrets when LoginPortal is hidden and re-shown via React <Activity>', async () => {
    mockLoginOwnerAction.mockResolvedValueOnce({ success: true });

    const { rerender } = render(
      <Activity mode="visible">
        <LoginPortal defaultMode="owner" />
      </Activity>
    );

    fireEvent.change(screen.getByLabelText(/Owner Email Address/i), {
      target: { value: 'owner@everytimecreamery.com' },
    });
    fireEvent.change(screen.getByLabelText(/^Password/i), {
      target: { value: 'OwnerPass123!' },
    });
    fireEvent.submit(screen.getByRole('form', { name: /Owner Login Form/i }));

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledTimes(1);
      expect(mockReplace).toHaveBeenCalledWith('/owner');
      expect(mockPush).not.toHaveBeenCalled();
      expect(mockRefresh).not.toHaveBeenCalled();
      expect(screen.getByText('Redirecting...')).toBeInTheDocument();
    });

    // Simulate Next.js 16 cacheComponents hiding /owner/login inside <Activity mode="hidden">
    rerender(
      <Activity mode="hidden">
        <LoginPortal defaultMode="owner" />
      </Activity>
    );

    // Simulate returning to /owner/login after signing out or switching portals
    rerender(
      <Activity mode="visible">
        <LoginPortal defaultMode="owner" />
      </Activity>
    );

    expect(screen.queryByText('Redirecting...')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    const submitButton = screen.getByRole('button', { name: /Sign In as Owner/i });
    expect(submitButton).toBeEnabled();

    const passwordInput = screen.getByLabelText(/^Password/i) as HTMLInputElement;
    expect(passwordInput.value).toBe('');
    expect(passwordInput).toBeEnabled();

    expect(screen.getByRole('tab', { name: /Staff Login/i })).toBeEnabled();
    expect(screen.getByRole('tab', { name: /Owner Login/i })).toBeEnabled();
  });

  it('2. Resets Staff Opening Terminal state and switches back to Owner mode when returning with ?error=unauthorized', async () => {
    currentSearchParams = new URLSearchParams('mode=staff');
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

    const { rerender } = render(
      <Activity mode="visible">
        <LoginPortal defaultMode="owner" />
      </Activity>
    );

    fireEvent.change(screen.getByLabelText(/Employee Code/i), {
      target: { value: 'C01' },
    });
    fireEvent.change(screen.getByLabelText(/Personal PIN/i), {
      target: { value: '1234' },
    });
    fireEvent.submit(screen.getByRole('form', { name: /Staff Login Form/i }));

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledTimes(1);
      expect(mockReplace).toHaveBeenCalledWith('/staff');
      expect(screen.getByText('Opening Terminal...')).toBeInTheDocument();
    });

    // Staff is now on /staff (<Activity mode="hidden"> on /owner/login)
    rerender(
      <Activity mode="hidden">
        <LoginPortal defaultMode="owner" />
      </Activity>
    );

    // Staff switches to /owner -> middleware redirects to /owner/login?error=unauthorized
    currentSearchParams = new URLSearchParams('error=unauthorized');
    rerender(
      <Activity mode="visible">
        <LoginPortal defaultMode="owner" />
      </Activity>
    );

    expect(screen.queryByText('Opening Terminal...')).not.toBeInTheDocument();
    expect(screen.getByText('Owner Portal Login')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Access restricted: Owner credentials required/i
    );
    expect(screen.getByRole('button', { name: /Sign In as Owner/i })).toBeEnabled();
  });

  it('3. Synchronizes login mode and URL error banner when search params change while mounted', () => {
    const { rerender } = render(<LoginPortal defaultMode="owner" />);

    // User manually clicks Staff Login tab
    fireEvent.click(screen.getByRole('tab', { name: /Staff Login/i }));
    expect(screen.getByText('Staff POS Login')).toBeInTheDocument();

    // URL changes to ?error=unauthorized (e.g. redirect back to owner login)
    currentSearchParams = new URLSearchParams('error=unauthorized');
    rerender(<LoginPortal defaultMode="owner" />);

    expect(screen.getByText('Owner Portal Login')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Access restricted: Owner credentials required/i
    );

    // Dismiss the alert by typing
    fireEvent.change(screen.getByLabelText(/Owner Email Address/i), {
      target: { value: 'owner@everytimecreamery.com' },
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // URL changes to ?redirect=/staff&error=session_expired
    currentSearchParams = new URLSearchParams(
      'redirect=%2Fstaff&error=session_expired'
    );
    rerender(<LoginPortal defaultMode="owner" />);

    expect(screen.getByText('Staff POS Login')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/session has expired/i);
  });

  it('4. Prevents duplicate in-flight login submissions and allows retry after failure', async () => {
    let resolveFirstAttempt!: (value: { success: boolean; error?: string }) => void;
    mockLoginOwnerAction.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstAttempt = resolve;
        })
    );

    render(<LoginPortal defaultMode="owner" />);

    fireEvent.change(screen.getByLabelText(/Owner Email Address/i), {
      target: { value: 'owner@everytimecreamery.com' },
    });
    fireEvent.change(screen.getByLabelText(/^Password/i), {
      target: { value: 'WrongPass123!' },
    });

    const form = screen.getByRole('form', { name: /Owner Login Form/i });
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(mockLoginOwnerAction).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstAttempt({ success: false, error: 'Invalid email or password.' });
    });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Invalid email or password.'
      );
    });

    mockLoginOwnerAction.mockResolvedValueOnce({ success: true });
    fireEvent.submit(form);

    await waitFor(() => {
      expect(mockLoginOwnerAction).toHaveBeenCalledTimes(2);
      expect(mockReplace).toHaveBeenCalledWith('/owner');
    });
  });

  it('5. Disables prefetch on all protected cross-portal links', () => {
    const { unmount: unmountHome } = render(<HomePage />);
    expect(
      screen.getByRole('link', { name: /Launch Staff Portal/i })
    ).toHaveAttribute('data-prefetch', 'false');
    expect(
      screen.getByRole('link', { name: /Enter Owner Portal/i })
    ).toHaveAttribute('data-prefetch', 'false');
    unmountHome();

    const { unmount: unmountSidebar } = render(
      <OwnerSidebar
        currentSection="dashboard"
        onSelectSection={vi.fn()}
        userEmail="owner@everytimecreamery.com"
        ownerName="Store Owner"
      />
    );
    expect(
      screen.getByRole('link', { name: /Switch to Staff POS/i })
    ).toHaveAttribute('data-prefetch', 'false');
    unmountSidebar();

    render(<LoginPortal defaultMode="owner" />);
    expect(
      screen.getByRole('link', { name: /Staff Member\? Go to Counter POS/i })
    ).toHaveAttribute('data-prefetch', 'false');
  });

  it('6. Disables Owner and Staff Sign Out buttons while logout Server Action is pending', async () => {
    let resolveOwnerLogout!: () => void;
    mockLogoutOwnerAction.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveOwnerLogout = resolve;
        })
    );

    const { unmount } = render(
      <OwnerSidebar
        currentSection="dashboard"
        onSelectSection={vi.fn()}
        userEmail="owner@everytimecreamery.com"
        ownerName="Store Owner"
      />
    );

    const ownerSignOutBtn = screen.getByRole('button', {
      name: /Sign out of Owner Portal/i,
    });
    expect(ownerSignOutBtn).toBeEnabled();

    fireEvent.click(ownerSignOutBtn);

    await waitFor(() => {
      expect(ownerSignOutBtn).toBeDisabled();
      expect(ownerSignOutBtn).toHaveTextContent('Signing Out...');
    });
    expect(mockLogoutOwnerAction).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveOwnerLogout();
    });

    await waitFor(() => {
      expect(ownerSignOutBtn).toBeEnabled();
      expect(ownerSignOutBtn).toHaveTextContent('Sign Out');
    });
    unmount();

    let resolveStaffLogout!: () => void;
    mockLogoutStaffAction.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStaffLogout = resolve;
        })
    );

    render(
      <PosHeader
        activeOrderToken="T1-001"
        activeOrderStatus="PROCESSING"
        onNewOrder={vi.fn()}
      />
    );

    const staffSignOutBtn = screen.getByRole('button', {
      name: /Sign out of Staff POS/i,
    });
    expect(staffSignOutBtn).toBeEnabled();

    fireEvent.click(staffSignOutBtn);

    await waitFor(() => {
      expect(staffSignOutBtn).toBeDisabled();
      expect(staffSignOutBtn).toHaveTextContent('Signing Out...');
    });
    expect(mockLogoutStaffAction).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStaffLogout();
    });

    await waitFor(() => {
      expect(staffSignOutBtn).toBeEnabled();
      expect(staffSignOutBtn).toHaveTextContent('Sign Out');
    });
  });

  it('7. Keys OwnerPortalClient and StaffPOS by authenticated identity in page entrypoints', () => {
    const ownerPageSrc = fs.readFileSync(
      path.join(process.cwd(), 'app/owner/page.tsx'),
      'utf-8'
    );
    const staffPageSrc = fs.readFileSync(
      path.join(process.cwd(), 'app/staff/page.tsx'),
      'utf-8'
    );

    expect(ownerPageSrc).toMatch(/<OwnerPortalClient[\s\S]*key=\{user\.id\}/);
    expect(staffPageSrc).toMatch(/<StaffPOS[\s\S]*key=\{actorKey\}/);
  });

  it('8. Does not render Portals / Switch Portal button in Staff PosHeader while keeping Sign Out', () => {
    render(
      <PosHeader
        activeOrderToken="T1-001"
        activeOrderStatus="PROCESSING"
        onNewOrder={vi.fn()}
        onOpenOrderHistory={vi.fn()}
      />
    );

    expect(screen.queryByTitle(/Switch Portal/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Portals/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /Portals|Switch Portal/i })
    ).not.toBeInTheDocument();

    expect(
      screen.getByRole('button', { name: /\+ New Order/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Order History/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Sign out of Staff POS/i })
    ).toBeEnabled();
  });

  it('9. PosHeader BrandLogo does not render a home navigation link bypassing Staff restrictions', () => {
    render(
      <PosHeader
        activeOrderToken="T1-001"
        activeOrderStatus="PROCESSING"
        onNewOrder={vi.fn()}
        onOpenOrderHistory={vi.fn()}
      />
    );

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
