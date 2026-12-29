'use client';

import React, { useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Trash2, AlertTriangle } from 'lucide-react';

interface ClearCartDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function ClearCartDialog({
  isOpen,
  onClose,
  onConfirm,
}: ClearCartDialogProps) {
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="clear-pos-cart-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-2xs animate-in fade-in duration-150"
    >
      <div className="bg-card rounded-2xl border border-border w-full max-w-sm shadow-2xl overflow-hidden p-6 text-center animate-in zoom-in-95 duration-150">
        <div className="w-12 h-12 rounded-full bg-red-50 dark:bg-red-950/45 text-brand border border-red-100 dark:border-red-900/60 flex items-center justify-center mx-auto mb-4">
          <AlertTriangle className="w-6 h-6" />
        </div>

        <h3 id="clear-pos-cart-title" className="text-lg font-bold text-foreground">
          Clear Order Cart?
        </h3>
        <p className="text-xs text-muted-foreground mt-2 leading-relaxed">
          All items on this order ticket will be permanently removed. This action cannot be undone.
        </p>

        <div className="mt-6 flex items-center gap-3">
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
            onClick={() => {
              onConfirm();
              onClose();
            }}
            className="flex-1 rounded-xl bg-primary hover:bg-primary-hover text-primary-foreground text-xs font-bold shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Trash2 className="size-3.5" />
            <span>Clear Cart</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

