import type { ProductCategory } from '@/lib/engine/types';

export interface ProductVisual {
  emoji: string;
  label: string;
  tileBgLight: string;
  tileBgDark: string;
  pillClass: string;
}

const CATEGORY_VISUALS: Record<ProductCategory, ProductVisual> = {
  snacks: {
    emoji: '🥨',
    label: 'Snacks',
    tileBgLight: 'bg-orange-50 border-orange-200/80',
    tileBgDark: 'dark:bg-orange-500/10 dark:border-orange-500/25',
    pillClass:
      'bg-orange-100 text-orange-900 dark:bg-orange-500/20 dark:text-orange-300',
  },
  others: {
    emoji: '🧃',
    label: 'Others',
    tileBgLight: 'bg-cyan-50 border-cyan-200/80',
    tileBgDark: 'dark:bg-cyan-500/10 dark:border-cyan-500/25',
    pillClass:
      'bg-cyan-100 text-cyan-900 dark:bg-cyan-500/20 dark:text-cyan-300',
  },
  desserts: {
    emoji: '🍰',
    label: 'Desserts',
    tileBgLight: 'bg-pink-50 border-pink-200/80',
    tileBgDark: 'dark:bg-pink-500/10 dark:border-pink-500/25',
    pillClass:
      'bg-pink-100 text-pink-900 dark:bg-pink-500/20 dark:text-pink-300',
  },
};

const ICON_EMOJI_OVERRIDES: Record<string, string> = {
  noodles: '🍜',
  chips: '🥔',
  'energy-drink': '⚡',
  soda: '🥤',
  cake: '🥧',
  snacks: '🌶️',
  chocolate: '🍫',
  biscuit: '🍪',
  pen: '🖊️',
  notebook: '📓',
  milk: '🥛',
  juice: '🧃',
};

export function getProductVisual(
  category: ProductCategory,
  iconKey?: string
): ProductVisual {
  const base = CATEGORY_VISUALS[category] ?? CATEGORY_VISUALS.snacks;
  const emoji = (iconKey && ICON_EMOJI_OVERRIDES[iconKey]) || base.emoji;
  return { ...base, emoji };
}
