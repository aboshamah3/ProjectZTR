'use client';

import { useState } from 'react';
import { cn } from '@/lib/utils';

/** Tile size and the padding that keeps a logo off the tile's edge. */
const SIZE = {
  xs: 'size-5 p-0.5 rounded',
  sm: 'size-7 p-1 rounded-md',
  md: 'size-9 p-1.5 rounded-md',
  lg: 'size-10 p-1.5 rounded-lg',
  card: 'size-9 p-1.5 rounded-lg',
} as const;

/** Two letters of a name for the letter tile ("Apify" → "AP", "Cal.com" → "CA", "Your mailbox" → "YM"). */
function initials(name: string): string {
  const words = name.replace(/\(.*?\)/g, ' ').split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
}

/**
 * A tool's or provider's logo on a light tile: brand logos come in every shape and colour, so each
 * sits on white (a light neutral in dark mode) with padding and is scaled to fit, never cropped.
 * The image comes from `tools.list` (a same-origin core URL or an inline `data:` URL) and is always
 * drawn through `<img>`, so an SVG runs nothing. No logo, or one that fails to load: a letter tile.
 */
export function ToolLogo({
  name,
  logo,
  size = 'sm',
  className,
}: {
  name: string;
  logo: string | null;
  size?: keyof typeof SIZE;
  className?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const show = logo !== null && failed !== logo;
  return (
    <span
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden border',
        show ? 'border-border bg-white dark:border-transparent dark:bg-zinc-100' : 'border-transparent bg-muted',
        SIZE[size],
        className,
      )}
      data-slot="tool-logo"
    >
      {show ? (
        // eslint-disable-next-line @next/next/no-img-element -- data: and same-origin logos, never optimised
        <img src={logo} alt="" className="size-full object-contain" loading="lazy" onError={() => setFailed(logo)} />
      ) : (
        <span className={cn('font-semibold text-secondary-foreground', size === 'xs' ? 'text-[0.5rem]' : size === 'lg' || size === 'card' ? 'text-xs' : 'text-[0.625rem]')} aria-hidden>
          {initials(name)}
        </span>
      )}
    </span>
  );
}
