'use client';

import React, { useState, useEffect } from 'react';
import {
  MenuItemPayload,
  MenuVariantPayload,
  deriveInteractionType,
} from '@/lib/supabase/menu';
import { saveMenuItemAction } from '@/app/actions/menu';
import { paiseToRupees, rupeesToPaise, formatPaise } from '@/lib/pos/calculations';
import { X, Plus, Trash2, Info, Sparkles, Star, Layers, IceCream } from 'lucide-react';

interface MenuItemFormDialogProps {
  isOpen: boolean;
  categories: any[];
  item: any | null; // null for Create, object for Edit
  onClose: () => void;
  onSaved: () => void;
}

export function MenuItemFormDialog({
  isOpen,
  categories,
  item,
  onClose,
  onSaved,
}: MenuItemFormDialogProps) {
  const [name, setName] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [priceRupees, setPriceRupees] = useState('');
  const [portionGrams, setPortionGrams] = useState(85);
  const [isPremium, setIsPremium] = useState(false);
  const [isFrequent, setIsFrequent] = useState(false);
  const [description, setDescription] = useState('');
  const [variants, setVariants] = useState<MenuVariantPayload[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (item) {
      setName(item.name || '');
      setCategoryId(item.category_id || categories[0]?.id || 'gelato');
      setPriceRupees(String(paiseToRupees(item.base_price_paise || 9900)));
      setPortionGrams(item.portion_grams || 85);
      setIsPremium(Boolean(item.is_premium));
      setIsFrequent(Boolean(item.is_frequent));
      setDescription(item.description || '');

      const existingVariants = (item.menu_variants || []).map((v: any) => ({
        id: v.id,
        label: v.label,
        price_paise: v.price_paise,
        volume_ml: v.volume_ml,
        is_archived: v.is_archived,
      }));
      setVariants(existingVariants);
      setErrorMessage(null);
    } else {
      setName('');
      setCategoryId(categories.find((c) => c.id !== 'frequent')?.id || 'gelato');
      setPriceRupees('99');
      setPortionGrams(85);
      setIsPremium(false);
      setIsFrequent(false);
      setDescription('');
      setVariants([]);
      setErrorMessage(null);
    }
  }, [item, categories, isOpen]);

  if (!isOpen) return null;

  const isGelatoCategory = categoryId === 'gelato';
  const effectiveVariants = isGelatoCategory ? [] : variants.filter((v) => !v.is_archived);
  const interactionType = deriveInteractionType(categoryId, effectiveVariants.length);

  const handleAddVariant = () => {
    setVariants((prev) => [
      ...prev,
      {
        label: '',
        price_paise: rupeesToPaise(parseFloat(priceRupees) || 99),
        volume_ml: null,
        is_archived: false,
      },
    ]);
  };

  const handleUpdateVariant = (index: number, updates: Partial<MenuVariantPayload>) => {
    setVariants((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], ...updates };
      return next;
    });
  };

  const handleRemoveVariant = (index: number) => {
    setVariants((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    setErrorMessage(null);

    const numRupees = parseFloat(priceRupees);
    if (!numRupees || numRupees <= 0) {
      setErrorMessage('Please enter a valid base price greater than ₹0.');
      setIsSubmitting(false);
      return;
    }

    const payload: MenuItemPayload = {
      id: item?.id,
      name: name.trim(),
      category_id: categoryId,
      base_price_paise: rupeesToPaise(numRupees),
      portion_grams: isGelatoCategory ? 85 : portionGrams,
      is_premium: isPremium,
      is_frequent: isFrequent,
      description: description.trim() || null,
      variants: isGelatoCategory ? [] : variants,
    };

    const res = await saveMenuItemAction(payload);
    if (!res.success) {
      setErrorMessage(res.error || 'Failed to save menu item');
      setIsSubmitting(false);
      return;
    }

    setIsSubmitting(false);
    onSaved();
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={item ? 'Edit Menu Item' : 'New Menu Item'}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-2xs animate-in fade-in duration-150"
    >
      <div className="bg-card rounded-2xl border border-border w-full max-w-xl shadow-2xl flex flex-col overflow-hidden max-h-[90vh] animate-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="px-5 py-4 border-b border-border bg-elevated flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-primary text-white flex items-center justify-center shadow-xs">
              <IceCream className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-black text-foreground tracking-tight">
                {item ? `Edit: ${item.name}` : 'Create Menu Item'}
              </h2>
              <p className="text-xs text-muted-foreground">
                Master Menu Catalog • Supabase Source of Truth
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto">
          {errorMessage && (
            <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/45 border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 text-xs flex items-center gap-2">
              <Info className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400" />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* Name & Category */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-foreground mb-1">
                Item Name <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                required
                placeholder="e.g. Madagascar Vanilla"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-border bg-elevated text-xs font-medium text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring/30"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-foreground mb-1">
                Category <span className="text-red-500">*</span>
              </label>
              <select
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-border bg-elevated text-xs font-bold text-foreground focus:outline-none focus:ring-2 focus:ring-ring/30 cursor-pointer"
              >
                {categories
                  .filter((c) => c.id !== 'frequent' && !c.is_archived)
                  .map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label} ({cat.id})
                    </option>
                  ))}
              </select>
            </div>
          </div>

          {/* Price & Portion */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-foreground mb-1">
                Base Price (₹ Rupees) <span className="text-red-500">*</span>
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-muted-foreground">₹</span>
                <input
                  type="number"
                  min="1"
                  step="1"
                  required
                  placeholder="99"
                  value={priceRupees}
                  onChange={(e) => setPriceRupees(e.target.value)}
                  className="w-full pl-7 pr-3 py-2 rounded-xl border border-border bg-elevated text-xs font-black text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring/30"
                />
              </div>
              <div className="text-[10.5px] text-muted-foreground mt-0.5">
                Saved as integer paise ({rupeesToPaise(parseFloat(priceRupees) || 0)} paise)
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-foreground mb-1">Portion Weight (grams)</label>
              <input
                type="number"
                disabled={isGelatoCategory}
                value={isGelatoCategory ? 85 : portionGrams}
                onChange={(e) => setPortionGrams(parseInt(e.target.value, 10) || 85)}
                className={`w-full px-3 py-2 rounded-xl border border-border text-xs font-bold ${
                  isGelatoCategory ? 'bg-subtle text-muted-foreground cursor-not-allowed' : 'bg-elevated text-foreground'
                }`}
              />
              {isGelatoCategory && (
                <div className="text-[10.5px] text-amber-700 dark:text-amber-300 mt-0.5">
                  Locked to 85g single scoop for artisan gelato (Invariant 2)
                </div>
              )}
            </div>
          </div>

          {/* Flags: Premium & Frequent */}
          <div className="grid grid-cols-2 gap-3 p-3 rounded-xl bg-elevated border border-border">
            <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-foreground">
              <input
                type="checkbox"
                checked={isPremium}
                onChange={(e) => setIsPremium(e.target.checked)}
                className="w-4 h-4 rounded accent-primary text-brand focus:ring-ring/30"
              />
              <span className="flex items-center gap-1">
                <Star className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 fill-amber-500" />
                <span>Premium Flavor</span>
              </span>
            </label>

            <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-foreground">
              <input
                type="checkbox"
                checked={isFrequent}
                onChange={(e) => setIsFrequent(e.target.checked)}
                className="w-4 h-4 rounded accent-primary text-brand focus:ring-ring/30"
              />
              <span className="flex items-center gap-1">
                <Sparkles className="w-3.5 h-3.5 text-brand" />
                <span>Show in Frequent View</span>
              </span>
            </label>
          </div>

          {/* Description */}
          <div>
            <label className="block text-xs font-bold text-foreground mb-1">Description / Notes (Optional)</label>
            <textarea
              rows={2}
              placeholder="e.g. Pure Bourbon vanilla bean with rich creamy custard base..."
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-border bg-elevated text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring/30 resize-none"
            />
          </div>

          {/* Variants Section (Only non-gelato categories) */}
          {!isGelatoCategory ? (
            <div className="border-t border-border pt-3">
              <div className="flex items-center justify-between mb-2">
                <div>
                  <div className="text-xs font-bold text-foreground">Size & Add-on Variants</div>
                  <div className="text-[10.5px] text-muted-foreground">
                    Tubs (250ml/500ml), hot chocolates, waffle pairings.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleAddVariant}
                  className="px-2.5 py-1 rounded-lg border border-border bg-elevated text-brand hover:bg-primary hover:text-white text-xs font-bold flex items-center gap-1 transition-colors cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Variant</span>
                </button>
              </div>

              {effectiveVariants.length === 0 ? (
                <div className="text-center py-4 bg-subtle rounded-xl border border-dashed border-border text-xs text-muted-foreground">
                  No variants defined. This item uses <strong>Direct Add</strong> (one-tap counter add).
                </div>
              ) : (
                <div className="space-y-2">
                  {variants.map((v, idx) => (
                    <div
                      key={idx}
                      className="flex items-center gap-2 p-2.5 rounded-xl border border-border bg-elevated"
                    >
                      <input
                        type="text"
                        placeholder="Label (e.g. 250ml)"
                        value={v.label}
                        onChange={(e) => handleUpdateVariant(idx, { label: e.target.value })}
                        className="flex-1 px-2.5 py-1.5 rounded-lg border border-border bg-card text-xs font-bold text-foreground"
                      />
                      <div className="relative w-24">
                        <span className="absolute left-2 top-1/2 -translate-y-1/2 text-xs font-bold text-muted-foreground">₹</span>
                        <input
                          type="number"
                          placeholder="Price"
                          value={paiseToRupees(v.price_paise)}
                          onChange={(e) =>
                            handleUpdateVariant(idx, {
                              price_paise: rupeesToPaise(parseFloat(e.target.value) || 0),
                            })
                          }
                          className="w-full pl-5 pr-2 py-1.5 rounded-lg border border-border bg-card text-xs font-black text-foreground"
                        />
                      </div>
                      <input
                        type="number"
                        placeholder="Volume ml"
                        value={v.volume_ml || ''}
                        onChange={(e) =>
                          handleUpdateVariant(idx, {
                            volume_ml: e.target.value ? parseInt(e.target.value, 10) : null,
                          })
                        }
                        className="w-20 px-2 py-1.5 rounded-lg border border-border bg-card text-xs text-foreground"
                      />
                      <button
                        type="button"
                        onClick={() => handleRemoveVariant(idx)}
                        className="p-1.5 text-muted-foreground hover:text-red-600 dark:hover:text-red-400 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="p-3 rounded-xl bg-blue-50 dark:bg-blue-950/45 border border-blue-200 dark:border-blue-800/70 text-xs text-blue-900 dark:text-blue-200 flex items-center gap-2">
              <Info className="w-4 h-4 text-blue-700 dark:text-blue-300 shrink-0" />
              <span>
                <strong>Direct Add Active:</strong> Gelato flavors are locked to an 85g portion and single base price.
              </span>
            </div>
          )}

          {/* Interaction Summary Banner */}
          <div className="flex items-center justify-between p-3 rounded-xl bg-subtle border border-border text-xs">
            <span className="text-muted-foreground">Derived Add Mode:</span>
            <span className="font-bold text-foreground bg-card px-2.5 py-0.5 rounded-md border border-border">
              {interactionType === 'direct' ? 'Direct Add (One-Tap)' : 'Options Dialog Mode'}
            </span>
          </div>

          {/* Footer Actions */}
          <div className="pt-2 flex items-center justify-end gap-2.5 border-t border-border">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 rounded-xl border border-border bg-card hover:bg-elevated text-xs font-bold text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-5 py-2 rounded-xl bg-primary hover:bg-primary-hover text-white text-xs font-bold transition-all shadow-xs disabled:opacity-50 cursor-pointer"
            >
              {isSubmitting ? 'Saving...' : item ? 'Save Changes' : 'Create Product'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
