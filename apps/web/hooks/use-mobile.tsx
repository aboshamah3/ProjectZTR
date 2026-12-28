'use client';

import { useSyncExternalStore } from 'react';

/** Below this width in pixels a page may start with its phone layout (Deals: the list, not the board). */
const DESKTOP_WIDTH = 992;

function onWidthChange(notify: () => void) {
  const phone = window.matchMedia(`(max-width: ${DESKTOP_WIDTH - 1}px)`);
  phone.addEventListener('change', notify);
  return () => phone.removeEventListener('change', notify);
}

/** Whether the window has a phone's width. On the server the answer is no. */
export function useIsMobile(): boolean {
  return useSyncExternalStore(
    onWidthChange,
    () => window.innerWidth < DESKTOP_WIDTH,
    () => false,
  );
}
