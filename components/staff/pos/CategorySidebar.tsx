'use client';

import React from 'react';
import { MENU_CATEGORIES, CategoryId, MenuCategory } from '@/lib/mock/menu';
import { getCategoryIconComponent } from '@/lib/pos/categoryIcons';

interface CategorySidebarProps {
  activeCategoryId: CategoryId;
  onSelectCategory: (id: CategoryId) => void;
  categories?: MenuCategory[];
}

export function CategorySidebar({
  activeCategoryId,
  onSelectCategory,
  categories,
}: CategorySidebarProps) {
  const displayCategories = categories && categories.length > 0 ? categories : MENU_CATEGORIES;
  return (
    <aside
      aria-label="Category Sidebar"
      className="w-full md:w-48 lg:w-52 bg-card rounded-2xl border border-border p-2.5 sm:p-3 shadow-xs flex flex-row md:flex-col gap-1.5 overflow-x-auto md:overflow-y-auto shrink-0"
    >
      <div className="hidden md:block px-2.5 py-1.5 mb-1 border-b border-border/70">
        <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
          Categories
        </span>
      </div>

      <nav
        aria-label="Menu Categories"
        className="flex flex-row md:flex-col gap-1.5 w-full min-w-max md:min-w-0"
      >
        {displayCategories.map((category) => {
          const IconComponent = getCategoryIconComponent(category);
          const isActive = activeCategoryId === category.id;

          return (
            <button
              key={category.id}
              type="button"
              onClick={() => onSelectCategory(category.id)}
              aria-pressed={isActive}
              className={`flex items-center gap-3 w-full px-3.5 py-3 rounded-xl font-bold text-sm transition-all select-none min-h-[48px] text-left cursor-pointer ${
                isActive
                  ? 'bg-primary text-white shadow-sm'
                  : 'bg-transparent text-foreground hover:bg-elevated hover:text-brand'
              }`}
            >
              <IconComponent
                className={`w-4 h-4 shrink-0 ${
                  isActive ? 'text-white' : 'text-brand'
                }`}
              />
              <span className="truncate">{category.label}</span>
            </button>
          );
        })}
      </nav>
    </aside>
  );
}

