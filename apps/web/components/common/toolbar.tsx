import type { ReactNode } from 'react';

/** The top of a page: its one title and, at the far end, what can be done here. */
export function Toolbar({ title, actions }: { title: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2.5 pb-5">
      <h1 className="text-lg font-semibold text-foreground">{title}</h1>
      {actions ? <div className="flex flex-wrap items-center gap-1.5 lg:gap-3.5">{actions}</div> : null}
    </div>
  );
}
