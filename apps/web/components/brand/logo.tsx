import { cn } from '@/lib/utils';

/** The marketing site's colours for the mark (SVG attributes cannot read CSS variables in every renderer). */
const GREEN = '#3dd46a';
const INK = '#04210d';

/**
 * The mark: a green disc with the dark Z-shaped stroke (the site's favicon). It carries its own
 * colours, so it reads the same on the light and the dark theme.
 */
export function LogoMark({ size = 32, className, title }: { size?: number; className?: string; title?: string }) {
  return (
    <svg
      viewBox="0 0 26 26"
      width={size}
      height={size}
      className={cn('shrink-0', className)}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      data-slot="logo-mark"
    >
      <circle cx="13" cy="13" r="13" fill={GREEN} />
      <path d="M7.6 8.2h10.2L8.2 17.6h6.1l4-3.9" fill="none" stroke={INK} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="18.6" cy="13.4" r="1.3" fill={INK} />
    </svg>
  );
}

/**
 * The text logo, "Zero-to-Revenue", in the site's wordmark face with the hyphens in brand green.
 * The words take the theme's foreground (near black on light, near white on dark); the hyphens take
 * the accent green (the deep green on light, where the bright one is too faint, the bright one on dark).
 */
export function Wordmark({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <span className={cn('ztr-wordmark text-foreground', className)} style={{ fontSize: size }} data-slot="wordmark">
      Zero<i className="text-primary-accent">-</i>to<i className="text-primary-accent">-</i>Revenue
    </span>
  );
}

/** Mark and wordmark side by side (auth pages, mobile header). */
export function Logo({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-2', className)} aria-label="Zero-to-Revenue" role="img">
      <LogoMark size={size} />
      <Wordmark size={Math.round(size * 0.72)} />
    </span>
  );
}
