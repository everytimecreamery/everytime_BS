'use client';

import React from 'react';
import { Search, X } from 'lucide-react';
import { Input } from '@/components/ui/input';

interface ProductSearchProps {
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onClearSearch: () => void;
}

export function ProductSearch({
  searchQuery,
  onSearchChange,
  onClearSearch,
}: ProductSearchProps) {
  return (
    <div className="relative w-full">
      <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-muted-foreground">
        <Search className="size-4" />
      </div>

      <Input
        type="text"
        value={searchQuery}
        onChange={(e) => onSearchChange(e.target.value)}
        placeholder="Search menu products..."
        aria-label="Search menu products"
        className="w-full h-11 pl-10 pr-10 rounded-xl bg-card border-border text-sm font-medium text-foreground placeholder:text-muted-foreground shadow-2xs"
      />

      {searchQuery && (
        <button
          type="button"
          onClick={onClearSearch}
          aria-label="Clear search"
          className="absolute inset-y-0 right-0 px-3 flex items-center text-muted-foreground hover:text-brand cursor-pointer"
        >
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}

