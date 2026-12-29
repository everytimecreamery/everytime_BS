'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  listStaffManagementDataAction,
  createStaffMemberAction,
  updateStaffMemberAction,
  setStaffMemberActiveAction,
  setStaffMemberPinAction,
  type StaffMemberRecord,
  type StaffStoreOption,
} from '@/app/actions/staff';
import {
  Users,
  UserPlus,
  Pencil,
  Ban,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  RefreshCw,
  Loader2,
  X,
  RotateCcw,
  KeyRound,
  Eye,
  EyeOff,
} from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';

function getStaffInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return name.trim().slice(0, 2).toUpperCase() || 'ST';
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CASHIER_CODE_REGEX = /^[A-Za-z0-9_-]{1,20}$/;
const PHONE_ALLOWED_REGEX = /^[0-9+\-()\s]{7,30}$/;
const PIN_REGEX = /^\d{4,8}$/;

export function StaffManagementView() {
  const [stores, setStores] = useState<StaffStoreOption[]>([]);
  const [employees, setEmployees] = useState<StaffMemberRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Add/Edit Modal state
  const [formModalOpen, setFormModalOpen] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState<StaffMemberRecord | null>(null);
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [cashierCode, setCashierCode] = useState('');
  const [initialPin, setInitialPin] = useState('');
  const [showInitialPin, setShowInitialPin] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Set / Change PIN Modal state
  const [pinTarget, setPinTarget] = useState<StaffMemberRecord | null>(null);
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [showPinFields, setShowPinFields] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [isSavingPin, setIsSavingPin] = useState(false);

  // Deactivation confirmation modal & status toggle state
  const [deactivateTarget, setDeactivateTarget] = useState<StaffMemberRecord | null>(null);
  const [busyStatusId, setBusyStatusId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await listStaffManagementDataAction();
      if (!res.success || !res.data) {
        setErrorMessage(res.error || 'Unable to load employee records.');
        return;
      }

      const loadedStores = res.data.stores || [];
      setStores(loadedStores);
      setEmployees(res.data.staffMembers || []);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unable to load employee records.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const storeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const store of stores) {
      map.set(store.id, store.name);
    }
    return map;
  }, [stores]);

  const activeCount = useMemo(
    () => employees.filter((emp) => emp.is_active).length,
    [employees]
  );

  const openAddModal = () => {
    setEditingEmployee(null);
    setFullName('');
    setEmail('');
    setPhone('');
    setCashierCode('');
    setInitialPin('');
    setShowInitialPin(false);
    setFormError(null);
    setFormModalOpen(true);
  };

  const openEditModal = (employee: StaffMemberRecord) => {
    setEditingEmployee(employee);
    setFullName(employee.full_name);
    setEmail(employee.email || '');
    setPhone(employee.phone || '');
    setCashierCode(employee.cashier_code);
    setInitialPin('');
    setShowInitialPin(false);
    setFormError(null);
    setFormModalOpen(true);
  };

  const closeFormModal = () => {
    if (isSaving) return;
    setFormModalOpen(false);
    setEditingEmployee(null);
    setInitialPin('');
    setFormError(null);
  };

  const openPinModal = (employee: StaffMemberRecord) => {
    setPinTarget(employee);
    setNewPin('');
    setConfirmPin('');
    setShowPinFields(false);
    setPinError(null);
  };

  const closePinModal = () => {
    if (isSavingPin) return;
    setPinTarget(null);
    setNewPin('');
    setConfirmPin('');
    setPinError(null);
  };

  const validateClientForm = (): string | null => {
    const trimmedName = fullName.trim();
    if (!trimmedName) {
      return 'Full name is required.';
    }
    if (trimmedName.length > 120) {
      return 'Full name must be 120 characters or fewer.';
    }

    const trimmedEmail = email.trim();
    if (trimmedEmail && !EMAIL_REGEX.test(trimmedEmail)) {
      return 'Please enter a valid email address.';
    }

    const trimmedPhone = phone.trim();
    if (trimmedPhone) {
      const digits = trimmedPhone.replace(/\D/g, '').length;
      if (!PHONE_ALLOWED_REGEX.test(trimmedPhone) || digits < 7 || digits > 15) {
        return 'Contact number must contain 7 to 15 digits.';
      }
    }

    const trimmedCode = cashierCode.trim();
    if (!trimmedCode) {
      return 'Unique cashier code is required.';
    }
    if (!CASHIER_CODE_REGEX.test(trimmedCode)) {
      return 'Cashier code must be 1–20 characters (letters, numbers, hyphens, or underscores).';
    }

    if (!editingEmployee && initialPin.length > 0 && !PIN_REGEX.test(initialPin)) {
      return 'Initial PIN must be 4 to 8 numeric digits.';
    }

    return null;
  };

  const handleSaveEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setErrorMessage(null);
    setSuccessMessage(null);

    const validationError = validateClientForm();
    if (validationError) {
      setFormError(validationError);
      return;
    }

    setIsSaving(true);
    try {
      const basePayload = {
        fullName: fullName.trim(),
        email: email.trim() || null,
        phone: phone.trim() || null,
        cashierCode: cashierCode.trim().toUpperCase(),
      };

      const res = editingEmployee
        ? await updateStaffMemberAction(editingEmployee.id, basePayload)
        : await createStaffMemberAction({
            ...basePayload,
            ...(initialPin ? { pin: initialPin } : {}),
          });

      if (!res.success) {
        setFormError(res.error || 'Failed to save employee record.');
        return;
      }

      const savedName = res.data?.full_name || basePayload.fullName;
      setFormModalOpen(false);
      setEditingEmployee(null);
      setInitialPin('');
      setSuccessMessage(
        editingEmployee
          ? `Updated employee record for ${savedName}.`
          : initialPin
            ? `Added employee ${savedName} (${basePayload.cashierCode}) with POS PIN configured.`
            : `Added employee ${savedName} (${basePayload.cashierCode}).`
      );
      await loadData();
    } catch (err: any) {
      setFormError(err?.message || 'Unexpected error while saving employee record.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSavePin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pinTarget) return;

    setPinError(null);
    setErrorMessage(null);
    setSuccessMessage(null);

    if (!PIN_REGEX.test(newPin)) {
      setPinError('PIN must be 4 to 8 numeric digits.');
      return;
    }
    if (newPin !== confirmPin) {
      setPinError('PIN confirmation does not match.');
      return;
    }

    setIsSavingPin(true);
    try {
      const res = await setStaffMemberPinAction(pinTarget.id, newPin);
      if (!res.success) {
        setPinError(res.error || 'Failed to update employee PIN.');
        return;
      }

      const targetName = pinTarget.full_name;
      setPinTarget(null);
      setNewPin('');
      setConfirmPin('');
      setSuccessMessage(
        `Updated POS login PIN for ${targetName}. Existing terminal sessions were revoked.`
      );
      await loadData();
    } catch (err: any) {
      setPinError(err?.message || 'Unexpected error while updating PIN.');
    } finally {
      setIsSavingPin(false);
    }
  };

  const handleToggleActive = async (employee: StaffMemberRecord, nextActive: boolean) => {
    setErrorMessage(null);
    setSuccessMessage(null);
    setBusyStatusId(employee.id);

    try {
      const res = await setStaffMemberActiveAction(employee.id, nextActive);
      if (!res.success) {
        setErrorMessage(res.error || 'Failed to update employee status.');
        return;
      }

      setDeactivateTarget(null);
      setSuccessMessage(
        nextActive
          ? `${employee.full_name} is now Active.`
          : `${employee.full_name} has been marked Inactive.`
      );
      await loadData();
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unexpected error while updating employee status.');
    } finally {
      setBusyStatusId(null);
    }
  };

  return (
    <div className="space-y-6">
      {errorMessage && (
        <Alert variant="destructive" role="alert" className="rounded-xl">
          <AlertCircle className="size-4 shrink-0" />
          <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
        </Alert>
      )}

      {successMessage && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/45 border border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-200 text-xs flex items-center gap-2"
        >
          <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span>{successMessage}</span>
        </div>
      )}

      {/* Header Card */}
      <Card className="rounded-2xl border-border/90 shadow-xs py-0">
        <CardContent className="p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="size-10 rounded-xl bg-elevated border border-border flex items-center justify-center text-brand shrink-0">
              <Users className="size-4" />
            </div>
            <div>
              <h2 className="text-base font-black text-foreground tracking-tight">
                Employees
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                {employees.length === 0
                  ? 'Maintain your store employee directory, cashier codes, and POS PINs.'
                  : `${activeCount} active · ${employees.length} total employee${employees.length === 1 ? '' : 's'}`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={loadData}
              disabled={loading}
              aria-label="Refresh Employees"
              className="h-9 px-3 rounded-xl bg-card hover:bg-elevated text-xs font-bold cursor-pointer"
            >
              <RefreshCw className={`size-3.5 ${loading ? 'animate-spin text-brand' : ''}`} />
              <span>Refresh</span>
            </Button>

            <Button
              type="button"
              size="sm"
              onClick={openAddModal}
              className="h-9 px-4 rounded-xl bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-bold shadow-xs cursor-pointer"
            >
              <UserPlus className="size-3.5" />
              <span>Add Employee</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Employee Table / Empty State */}
      <Card className="rounded-2xl border-border/90 shadow-xs overflow-hidden py-0">
        {loading && employees.length === 0 ? (
          <div className="py-12 text-center text-xs text-muted-foreground flex items-center justify-center gap-2">
            <Loader2 className="size-4 animate-spin text-brand" />
            <span>Loading employees...</span>
          </div>
        ) : employees.length === 0 ? (
          <Empty className="py-12 px-6 border-0">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Users className="size-5 text-brand" />
              </EmptyMedia>
              <EmptyTitle className="text-sm font-bold">No employees added yet</EmptyTitle>
              <EmptyDescription className="text-xs max-w-sm">
                Add your store employees with their unique cashier code and POS login PIN.
              </EmptyDescription>
            </EmptyHeader>
            <Button
              type="button"
              size="sm"
              onClick={openAddModal}
              className="mt-2 h-9 px-4 rounded-xl bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-bold cursor-pointer"
            >
              <UserPlus className="size-3.5" />
              <span>Add Employee</span>
            </Button>
          </Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table className="text-xs">
              <TableHeader className="bg-elevated/80">
                <TableRow className="border-border hover:bg-transparent">
                  <TableHead className="py-3 px-4 font-bold text-muted-foreground">Employee Name</TableHead>
                  <TableHead className="py-3 px-4 font-bold text-muted-foreground">Email</TableHead>
                  <TableHead className="py-3 px-4 font-bold text-muted-foreground">Contact Number</TableHead>
                  <TableHead className="py-3 px-4 font-bold text-muted-foreground">Assigned Store</TableHead>
                  <TableHead className="py-3 px-4 font-bold text-muted-foreground">Cashier Code</TableHead>
                  <TableHead className="py-3 px-4 font-bold text-muted-foreground">POS PIN</TableHead>
                  <TableHead className="py-3 px-4 font-bold text-muted-foreground">Status</TableHead>
                  <TableHead className="py-3 px-4 text-right font-bold text-muted-foreground">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="divide-y divide-border/70">
                {employees.map((employee) => {
                  const isActive = employee.is_active;
                  const hasPin = Boolean(employee.has_pin || employee.pin_updated_at);
                  const storeName = storeNameById.get(employee.store_id) || 'Unknown Store';
                  const isBusy = busyStatusId === employee.id;

                  return (
                    <TableRow
                      key={employee.id}
                      data-status={isActive ? 'active' : 'inactive'}
                      className={
                        isActive
                          ? 'bg-card hover:bg-elevated/60 transition-colors border-border/60'
                          : 'bg-subtle/70 text-muted-foreground transition-colors border-border/60'
                      }
                    >
                      <TableCell className="py-3 px-4 font-bold text-foreground">
                        <div className="flex items-center gap-2.5">
                          <Avatar className="size-7 border border-border shrink-0">
                            <AvatarFallback
                              className={
                                isActive
                                  ? 'bg-primary/10 text-brand text-[10px] font-bold'
                                  : 'bg-muted text-muted-foreground text-[10px] font-bold'
                              }
                            >
                              {getStaffInitials(employee.full_name)}
                            </AvatarFallback>
                          </Avatar>
                          <span className={isActive ? '' : 'text-muted-foreground'}>
                            {employee.full_name}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="py-3 px-4 text-foreground/80">
                        {employee.email || <span className="text-muted-foreground/70">—</span>}
                      </TableCell>
                      <TableCell className="py-3 px-4 text-foreground/80 tabular-nums">
                        {employee.phone || <span className="text-muted-foreground/70">—</span>}
                      </TableCell>
                      <TableCell className="py-3 px-4 text-foreground/80">{storeName}</TableCell>
                      <TableCell className="py-3 px-4">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-elevated border border-border font-mono font-bold text-brand tabular-nums">
                          {employee.cashier_code}
                        </span>
                      </TableCell>
                      <TableCell className="py-3 px-4">
                        <Badge
                          variant={hasPin ? 'success' : 'warning'}
                          className="text-[10px] font-bold gap-1"
                        >
                          <KeyRound className="size-2.5" />
                          <span>{hasPin ? 'PIN Set' : 'Not Set'}</span>
                        </Badge>
                      </TableCell>
                      <TableCell className="py-3 px-4">
                        <Badge
                          variant={isActive ? 'success' : 'subtle'}
                          className="text-[10px] font-bold"
                        >
                          {isActive ? 'Active' : 'Inactive'}
                        </Badge>
                      </TableCell>
                      <TableCell className="py-3 px-4 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => openPinModal(employee)}
                            disabled={isBusy}
                            aria-label={`${hasPin ? 'Change PIN' : 'Set PIN'} for ${employee.full_name}`}
                            className="h-7 px-2.5 rounded-lg bg-card hover:bg-elevated text-foreground text-[11px] font-bold cursor-pointer"
                          >
                            <KeyRound className="size-3 text-brand" />
                            <span>{hasPin ? 'Change PIN' : 'Set PIN'}</span>
                          </Button>

                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => openEditModal(employee)}
                            disabled={isBusy}
                            aria-label={`Edit ${employee.full_name}`}
                            className="h-7 px-2.5 rounded-lg bg-card hover:bg-elevated text-foreground text-[11px] font-bold cursor-pointer"
                          >
                            <Pencil className="size-3 text-muted-foreground" />
                            <span>Edit</span>
                          </Button>

                          {isActive ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              onClick={() => setDeactivateTarget(employee)}
                              disabled={isBusy}
                              aria-label={`Deactivate ${employee.full_name}`}
                              className="h-7 px-2.5 rounded-lg border-destructive/30 bg-card hover:bg-destructive/10 text-destructive text-[11px] font-bold cursor-pointer"
                            >
                              <Ban className="size-3" />
                              <span>Deactivate</span>
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              onClick={() => handleToggleActive(employee, true)}
                              disabled={isBusy}
                              aria-label={`Activate ${employee.full_name}`}
                              className="h-7 px-2.5 rounded-lg border-emerald-200 dark:border-emerald-800/70 bg-emerald-50 dark:bg-emerald-950/45 hover:bg-emerald-100 dark:hover:bg-emerald-950/75 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold cursor-pointer"
                            >
                              {isBusy ? (
                                <Loader2 className="size-3 animate-spin" />
                              ) : (
                                <RotateCcw className="size-3" />
                              )}
                              <span>{isBusy ? 'Activating...' : 'Activate'}</span>
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      {/* Add / Edit Employee Dialog */}
      {formModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={editingEmployee ? 'Edit Employee' : 'Add Employee'}
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-2xs"
        >
          <div className="bg-card rounded-2xl border border-border w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-border bg-elevated flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-primary text-white flex items-center justify-center shadow-xs">
                  <UserPlus className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-black text-foreground">
                    {editingEmployee ? `Edit Employee: ${editingEmployee.full_name}` : 'Add Employee'}
                  </h3>
                  <p className="text-[11px] text-muted-foreground">
                    Store employee record & cashier code
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={closeFormModal}
                disabled={isSaving}
                aria-label="Close employee dialog"
                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-border/40 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveEmployee} noValidate className="p-5 space-y-4">
              {formError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 text-xs flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                  <span>{formError}</span>
                </div>
              )}

              <div>
                <label htmlFor="employee-full-name" className="block text-xs font-bold text-foreground mb-1">
                  Full Name <span className="text-brand">*</span>
                </label>
                <input
                  id="employee-full-name"
                  type="text"
                  required
                  placeholder="e.g. Priya Sharma"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  disabled={isSaving}
                  className="w-full h-9 px-3 rounded-xl border border-border bg-elevated text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </div>

              <div>
                <label htmlFor="employee-cashier-code" className="block text-xs font-bold text-foreground mb-1">
                  Unique Cashier Code <span className="text-brand">*</span>
                </label>
                <input
                  id="employee-cashier-code"
                  type="text"
                  required
                  placeholder="e.g. C01"
                  value={cashierCode}
                  onChange={(e) => setCashierCode(e.target.value)}
                  disabled={isSaving}
                  className="w-full h-9 px-3 rounded-xl border border-border bg-elevated text-xs text-foreground placeholder:text-muted-foreground uppercase focus:outline-none focus:border-primary"
                />
              </div>

              {!editingEmployee && (
                <div>
                  <label htmlFor="employee-initial-pin" className="block text-xs font-bold text-foreground mb-1">
                    Initial POS PIN <span className="text-muted-foreground font-normal">(optional, 4–8 digits)</span>
                  </label>
                  <div className="relative">
                    <input
                      id="employee-initial-pin"
                      type={showInitialPin ? 'text' : 'password'}
                      inputMode="numeric"
                      maxLength={8}
                      placeholder="••••"
                      value={initialPin}
                      onChange={(e) => setInitialPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                      disabled={isSaving}
                      className="w-full h-9 pl-3 pr-9 rounded-xl border border-border bg-elevated text-xs text-foreground placeholder:text-muted-foreground tracking-widest focus:outline-none focus:border-primary"
                    />
                    <button
                      type="button"
                      onClick={() => setShowInitialPin(!showInitialPin)}
                      aria-label={showInitialPin ? 'Hide initial PIN' : 'Show initial PIN'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground p-0.5 cursor-pointer"
                    >
                      {showInitialPin ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
              )}

              <div>
                <label htmlFor="employee-email" className="block text-xs font-bold text-foreground mb-1">
                  Employee Email <span className="text-muted-foreground font-normal">(optional)</span>
                </label>
                <input
                  id="employee-email"
                  type="email"
                  placeholder="employee@everytimecreamery.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={isSaving}
                  className="w-full h-9 px-3 rounded-xl border border-border bg-elevated text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </div>

              <div>
                <label htmlFor="employee-phone" className="block text-xs font-bold text-foreground mb-1">
                  Contact Number <span className="text-muted-foreground font-normal">(optional)</span>
                </label>
                <input
                  id="employee-phone"
                  type="tel"
                  placeholder="e.g. +91 98765 43210"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  disabled={isSaving}
                  className="w-full h-9 px-3 rounded-xl border border-border bg-elevated text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-border">
                <button
                  type="button"
                  onClick={closeFormModal}
                  disabled={isSaving}
                  className="h-9 px-4 rounded-xl border border-border bg-card hover:bg-elevated text-xs font-bold text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="h-9 px-4 rounded-xl bg-primary hover:bg-primary-hover text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-60"
                >
                  {isSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>
                    {isSaving
                      ? 'Saving...'
                      : editingEmployee
                        ? 'Save Changes'
                        : 'Add Employee'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Set / Change Employee PIN Dialog */}
      {pinTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Set PIN for ${pinTarget.full_name}`}
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-2xs"
        >
          <div className="bg-card rounded-2xl border border-border w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-border bg-elevated flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-[#222222] dark:bg-elevated dark:border dark:border-border text-white flex items-center justify-center shadow-xs">
                  <KeyRound className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-black text-foreground">
                    {pinTarget.has_pin || pinTarget.pin_updated_at ? 'Change POS PIN' : 'Set POS PIN'}
                  </h3>
                  <p className="text-[11px] text-muted-foreground">
                    {pinTarget.full_name} ({pinTarget.cashier_code})
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={closePinModal}
                disabled={isSavingPin}
                aria-label="Close PIN dialog"
                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-border/40 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSavePin} noValidate className="p-5 space-y-4">
              {pinError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 text-xs flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                  <span>{pinError}</span>
                </div>
              )}

              <div>
                <label htmlFor="staff-new-pin" className="block text-xs font-bold text-foreground mb-1">
                  New PIN (4–8 digits) <span className="text-brand">*</span>
                </label>
                <div className="relative">
                  <input
                    id="staff-new-pin"
                    type={showPinFields ? 'text' : 'password'}
                    inputMode="numeric"
                    maxLength={8}
                    required
                    placeholder="••••"
                    value={newPin}
                    onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                    disabled={isSavingPin}
                    className="w-full h-9 pl-3 pr-9 rounded-xl border border-border bg-elevated text-xs text-foreground placeholder:text-muted-foreground tracking-widest focus:outline-none focus:border-primary"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPinFields(!showPinFields)}
                    aria-label={showPinFields ? 'Hide PIN inputs' : 'Show PIN inputs'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground p-0.5 cursor-pointer"
                  >
                    {showPinFields ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label htmlFor="staff-confirm-pin" className="block text-xs font-bold text-foreground mb-1">
                  Confirm PIN <span className="text-brand">*</span>
                </label>
                <input
                  id="staff-confirm-pin"
                  type={showPinFields ? 'text' : 'password'}
                  inputMode="numeric"
                  maxLength={8}
                  required
                  placeholder="••••"
                  value={confirmPin}
                  onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                  disabled={isSavingPin}
                  className="w-full h-9 px-3 rounded-xl border border-border bg-elevated text-xs text-foreground placeholder:text-muted-foreground tracking-widest focus:outline-none focus:border-primary"
                />
              </div>

              <p className="text-[11px] text-muted-foreground bg-elevated p-3 rounded-xl border border-border">
                PINs are stored using salted scrypt hashing and are never visible after saving. Saving a new PIN signs the employee out of active POS sessions.
              </p>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-border">
                <button
                  type="button"
                  onClick={closePinModal}
                  disabled={isSavingPin}
                  className="h-9 px-4 rounded-xl border border-border bg-card hover:bg-elevated text-xs font-bold text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingPin}
                  className="h-9 px-4 rounded-xl bg-[#222222] dark:bg-elevated dark:border dark:border-border hover:bg-[#333333] dark:hover:bg-[#2F353C] text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-60"
                >
                  {isSavingPin && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isSavingPin ? 'Saving PIN...' : 'Save PIN'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirm Deactivation Dialog */}
      {deactivateTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Deactivate ${deactivateTarget.full_name}`}
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-2xs"
        >
          <div className="bg-card rounded-2xl border border-border w-full max-w-md shadow-2xl p-5 space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-red-50 dark:bg-red-950/45 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800/70 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-black text-foreground">
                  Deactivate {deactivateTarget.full_name}?
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Cashier Code: {deactivateTarget.cashier_code}
                </p>
              </div>
            </div>

            <p className="text-xs text-foreground/80 bg-elevated p-3.5 rounded-xl border border-border leading-relaxed">
              This employee will be marked as <strong>Inactive</strong>, immediately revoked from active POS sessions, and denied POS login until reactivated. Their record will stay visible in the employee list and can be reactivated at any time.
            </p>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-border">
              <button
                type="button"
                onClick={() => setDeactivateTarget(null)}
                disabled={busyStatusId === deactivateTarget.id}
                className="h-9 px-4 rounded-xl border border-border bg-card hover:bg-elevated text-xs font-bold text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleToggleActive(deactivateTarget, false)}
                disabled={busyStatusId === deactivateTarget.id}
                className="h-9 px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60"
              >
                {busyStatusId === deactivateTarget.id && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>
                  {busyStatusId === deactivateTarget.id ? 'Deactivating...' : 'Confirm Deactivate'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
