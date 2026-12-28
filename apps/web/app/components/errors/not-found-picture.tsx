/**
 * A page that is not there: its outline, dashed, with a magnifying glass over it. Drawn for ZTR. The
 * colours are the theme's, so one picture serves light and dark.
 */
export function NotFoundPicture({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 200 160" fill="none" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <circle cx="100" cy="80" r="76" className="fill-muted" />
      {/* The sheet with its folded corner, and three lines of text. */}
      <path d="M62 24h50l26 26v82a6 6 0 0 1-6 6H62a6 6 0 0 1-6-6V30a6 6 0 0 1 6-6Z" strokeDasharray="1 9" className="fill-background stroke-muted-foreground" />
      <path d="M112 24v20a6 6 0 0 0 6 6h20" strokeDasharray="1 9" className="stroke-muted-foreground" />
      <path d="M74 62h24M74 80h14M74 98h12" className="stroke-input" />
      {/* The glass. */}
      <path d="m139 119 19 19" strokeWidth="10" className="stroke-primary-accent" />
      <circle cx="120" cy="100" r="26" className="fill-background stroke-primary-accent" />
      <path d="m111 91 18 18m0-18-18 18" className="stroke-primary-accent" />
    </svg>
  );
}
