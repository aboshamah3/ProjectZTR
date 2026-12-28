'use client';

import { useEffect, useState } from 'react';
import { useTheme } from 'next-themes';
import { Button } from '@/components/ui/button';
import { SMOKE } from '@/components/ui/x21';
import { RemoteSelectDemo } from './remote-select-demo';

/** The `/dev/blocks` grid: one cell per x21 smoke entry, with a light/dark toggle. */
export function BlocksGrid() {
  const { resolvedTheme, setTheme } = useTheme();
  // The theme is known only in the browser; render the server's label until mounted, so hydration matches.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const dark = mounted && resolvedTheme === 'dark';
  return (
    <main className="w-full min-h-full overflow-auto bg-background p-6 text-foreground">
      <header className="mb-6 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">Installed 21st components</h1>
          <p className="text-sm text-muted-foreground">Development only. Each cell is one component with its demo props.</p>
        </div>
        <Button variant="outline" onClick={() => setTheme(dark ? 'light' : 'dark')}>
          {dark ? 'Light mode' : 'Dark mode'}
        </Button>
      </header>
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        {Object.entries(SMOKE).map(([name, render]) => (
          <section key={name} className="min-w-0 rounded-xl border border-border p-4">
            <h2 className="mb-3 font-mono text-xs text-muted-foreground">{name}</h2>
            <div className="flex min-w-0 justify-center-safe overflow-auto">{render()}</div>
          </section>
        ))}
      </div>
      <section className="mt-6 min-w-0 rounded-xl border border-border p-4">
        <h2 className="mb-3 font-mono text-xs text-muted-foreground">blocks/remote-select</h2>
        <RemoteSelectDemo />
      </section>
    </main>
  );
}
