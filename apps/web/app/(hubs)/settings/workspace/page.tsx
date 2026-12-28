'use client';

import { useEffect, useState } from 'react';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { ApiKeys } from './components/api-keys';
import { InAppAi } from './components/in-app-ai';
import { Updates } from './components/updates';
import { WorkspaceBasics } from './components/workspace-basics';

const ITEMS = ['basics', 'updates', 'api-keys', 'ai'] as const;

/** How long a section named in the address is kept in view while the ones above it load. */
const HOLD_MS = 15_000;
/** What a person does to move the page: from then on it stays where they put it. */
const MOVES = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/** Brings a section to the top and back there each time the sections change size. Returns how to let go. */
function holdInView(section: HTMLElement): () => void {
  const show = () => section.scrollIntoView({ block: 'start' });
  const size = new ResizeObserver(show);
  const letGo = () => {
    size.disconnect();
    clearTimeout(timer);
    for (const m of MOVES) window.removeEventListener(m, letGo);
  };
  const timer = setTimeout(letGo, HOLD_MS);
  for (const m of MOVES) window.addEventListener(m, letGo, { passive: true });
  if (section.parentElement) size.observe(section.parentElement);
  show();
  return letGo;
}

/**
 * Settings → Workspace: compact accordions for the workspace, updates of ZTR and its modules, ProjectZTR API
 * keys and the optional in-app AI. `#updates`, `#ai`, `#api-keys` open that one. Team access is not shown: inviting a teammate has no
 * working path yet (no invite form, email or accept page), so it comes back with that feature.
 */
export default function WorkspacePage() {
  const [open, setOpen] = useState<string[]>(['basics', 'updates']);
  useEffect(() => {
    let letGo = () => {};
    let frame = 0;
    const fromHash = () => {
      const h = window.location.hash.slice(1);
      if (!(ITEMS as readonly string[]).includes(h)) return;
      setOpen((prev) => (prev.includes(h) ? prev : [...prev, h]));
      // The browser's own jump to the anchor runs before the section is open and before the
      // sections above it have loaded (the list of modules is long), so it can leave the named section
      // below the fold.
      letGo();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const section = document.getElementById(h);
        if (section) letGo = holdInView(section);
      });
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    return () => {
      window.removeEventListener('hashchange', fromHash);
      cancelAnimationFrame(frame);
      letGo();
    };
  }, []);

  return (
    <Accordion type="multiple" variant="outline" value={open} onValueChange={setOpen} className="flex max-w-4xl flex-col gap-2">
      <AccordionItem value="basics" id="basics">
        <AccordionTrigger className="py-3 text-sm">Workspace</AccordionTrigger>
        <AccordionContent className="pb-4">
          <WorkspaceBasics />
        </AccordionContent>
      </AccordionItem>
      <AccordionItem value="updates" id="updates">
        <AccordionTrigger className="py-3 text-sm">Updates and modules</AccordionTrigger>
        <AccordionContent className="pb-4">
          <Updates />
        </AccordionContent>
      </AccordionItem>
      <AccordionItem value="api-keys" id="api-keys">
        <AccordionTrigger className="py-3 text-sm">ProjectZTR API keys</AccordionTrigger>
        <AccordionContent className="pb-4">
          <ApiKeys />
        </AccordionContent>
      </AccordionItem>
      <AccordionItem value="ai" id="ai" data-tour="ai-key">
        <AccordionTrigger className="py-3 text-sm">In-app AI (optional)</AccordionTrigger>
        <AccordionContent className="pb-4">
          <InAppAi />
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
