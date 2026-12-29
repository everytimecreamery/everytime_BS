'use client';

import React, { useState, useEffect } from 'react';
import { DiscountConfig, validateDiscountPercent } from '@/lib/pos/calculations';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tag, Info } from 'lucide-react';

interface DiscountDialogProps {
  isOpen: boolean;
  currentDiscount: DiscountConfig;
  onClose: () => void;
  onApplyDiscount: (discount: DiscountConfig) => void;
}

function DiscountDialogModal({
  currentDiscount,
  onClose,
  onApplyDiscount,
}: Omit<DiscountDialogProps, 'isOpen'>) {
  const [selectedType, setSelectedType] = useState<DiscountConfig['type']>(
    currentDiscount.type
  );
  const [customValue, setCustomValue] = useState<string>(
    currentDiscount.type === 'custom' ? currentDiscount.percent.toString() : ''
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const handleApply = () => {
    if (selectedType === 'none') {
      onApplyDiscount({ type: 'none', percent: 0 });
      onClose();
    } else if (selectedType === 'percent_5') {
      onApplyDiscount({ type: 'percent_5', percent: 5 });
      onClose();
    } else if (selectedType === 'percent_10') {
      onApplyDiscount({ type: 'percent_10', percent: 10 });
      onClose();
    } else if (selectedType === 'custom') {
      const trimmed = customValue.trim();
      if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
        setErrorMessage('Enter a valid percentage (up to 2 decimal places, e.g. 15 or 12.5).');
        return;
      }
      const num = Number(trimmed);
      const validation = validateDiscountPercent(num);
      if (!validation.isValid) {
        setErrorMessage(
          validation.error || 'Please enter a valid percentage (0 to less than 100)'
        );
        return;
      }
      onApplyDiscount({ type: 'custom', percent: validation.sanitizedPercent });
      onClose();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="discount-dialog-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-2xs animate-in fade-in duration-150"
    >
      <div className="bg-card rounded-2xl border border-border w-full max-w-sm shadow-2xl overflow-hidden p-6 text-center animate-in zoom-in-95 duration-150">
        <div className="w-12 h-12 rounded-full bg-elevated text-brand border border-border flex items-center justify-center mx-auto mb-3">
          <Tag className="w-6 h-6" />
        </div>

        <h3 id="discount-dialog-title" className="text-lg font-bold text-foreground">
          Apply Order Discount
        </h3>
        <p className="text-xs text-muted-foreground mt-1 mb-4">
          Select standard or custom discount
        </p>

        {/* Policy notice */}
        <div className="mb-4 flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-elevated border border-border text-[10px] text-muted-foreground text-left">
          <Info className="w-3.5 h-3.5 text-brand shrink-0" />
          <span>Discounts must be less than 100% and are validated by the server at checkout.</span>
        </div>

        {/* Quick Options */}
        <div className="grid grid-cols-2 gap-2 mb-4">
          <button
            type="button"
            onClick={() => {
              setSelectedType('none');
              setErrorMessage(null);
            }}
            className={`h-11 rounded-xl text-xs font-bold border transition-all cursor-pointer ${selectedType === 'none'
              ? 'bg-primary text-white border-primary shadow-2xs'
              : 'bg-card text-foreground border-border hover:bg-elevated'
              }`}
          >
            No Discount
          </button>

          <button
            type="button"
            onClick={() => {
              setSelectedType('percent_5');
              setErrorMessage(null);
            }}
            className={`h-11 rounded-xl text-xs font-bold border transition-all cursor-pointer ${selectedType === 'percent_5'
              ? 'bg-primary text-white border-primary shadow-2xs'
              : 'bg-card text-foreground border-border hover:bg-elevated'
              }`}
          >
            5% Discount
          </button>

          <button
            type="button"
            onClick={() => {
              setSelectedType('percent_10');
              setErrorMessage(null);
            }}
            className={`h-11 rounded-xl text-xs font-bold border transition-all cursor-pointer ${selectedType === 'percent_10'
              ? 'bg-primary text-white border-primary shadow-2xs'
              : 'bg-card text-foreground border-border hover:bg-elevated'
              }`}
          >
            10% Discount
          </button>

          <button
            type="button"
            onClick={() => {
              setSelectedType('custom');
              setErrorMessage(null);
            }}
            className={`h-11 rounded-xl text-xs font-bold border transition-all cursor-pointer ${selectedType === 'custom'
              ? 'bg-primary text-white border-primary shadow-2xs'
              : 'bg-card text-foreground border-border hover:bg-elevated'
              }`}
          >
            Custom %
          </button>
        </div>

        {/* Custom Input */}
        {selectedType === 'custom' && (
          <div className="mb-4 text-left">
            <label htmlFor="custom-discount-input" className="block text-xs font-bold text-foreground mb-1.5">
              Enter Percentage (0 to below 100):
            </label>
            <div className="relative">
              <Input
                id="custom-discount-input"
                type="number"
                min="0"
                max="99.99"
                step="0.5"
                value={customValue}
                onChange={(e) => {
                  setCustomValue(e.target.value);
                  setErrorMessage(null);
                }}
                placeholder="e.g. 15"
                className="w-full h-11 px-3 pr-8 rounded-xl border-border bg-card text-sm text-foreground"
              />
              <span className="absolute inset-y-0 right-3 flex items-center text-sm font-bold text-muted-foreground">
                %
              </span>
            </div>
            {errorMessage && (
              <p className="text-[11px] font-semibold text-brand mt-1.5">
                {errorMessage}
              </p>
            )}
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex items-center gap-3 mt-4">
          <Button
            type="button"
            variant="outline"
            size="touch"
            onClick={onClose}
            className="flex-1 rounded-xl border-border bg-card hover:bg-elevated text-xs font-bold text-muted-foreground hover:text-foreground cursor-pointer"
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="touch"
            onClick={handleApply}
            className="flex-1 rounded-xl bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-bold shadow-xs cursor-pointer"
          >
            Apply Discount
          </Button>
        </div>
      </div>
    </div>
  );
}

export function DiscountDialog({
  isOpen,
  currentDiscount,
  onClose,
  onApplyDiscount,
}: DiscountDialogProps) {
  if (!isOpen) return null;
  return (
    <DiscountDialogModal
      currentDiscount={currentDiscount}
      onClose={onClose}
      onApplyDiscount={onApplyDiscount}
    />
  );
}
