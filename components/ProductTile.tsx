'use client';

import { useState } from 'react';
import type { ProductCategory } from '@/lib/engine/types';
import { getProductVisual } from '@/lib/product-visuals';

interface ProductTileProps {
  name: string;
  category: ProductCategory;
  iconKey?: string;
  imageUrl?: string;
  size?: 'sm' | 'md' | 'lg';
}

export function ProductTile({
  name,
  category,
  iconKey,
  imageUrl,
  size = 'lg',
}: ProductTileProps) {
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const visual = getProductVisual(category, iconKey);

  const normalizedUrl = imageUrl?.trim() || '';
  const isUnuploadedDefault = normalizedUrl.startsWith('/products/');
  const shouldAttemptImg =
    normalizedUrl.length > 0 &&
    !isUnuploadedDefault &&
    failedUrl !== normalizedUrl;
  const showLoadedImg =
    shouldAttemptImg && loadedUrl === normalizedUrl;

  const sizeClass =
    size === 'sm'
      ? 'h-10 w-10 text-xl rounded-lg'
      : size === 'md'
        ? 'h-14 w-14 text-2xl rounded-xl'
        : 'h-24 w-full text-4xl rounded-xl';

  return (
    <div
      className={`relative flex shrink-0 items-center justify-center overflow-hidden border ${sizeClass} ${visual.tileBgLight} ${visual.tileBgDark}`}
    >
      <span
        aria-hidden="true"
        className={`select-none transition-transform duration-200 ${
          showLoadedImg ? 'opacity-0' : 'opacity-100'
        }`}
      >
        {visual.emoji}
      </span>

      {shouldAttemptImg && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={normalizedUrl}
          alt={name}
          onLoad={() => setLoadedUrl(normalizedUrl)}
          onError={() => setFailedUrl(normalizedUrl)}
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-200 ${
            showLoadedImg ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}
    </div>
  );
}
