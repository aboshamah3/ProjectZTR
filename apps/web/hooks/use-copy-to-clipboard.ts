'use client';

import { useEffect, useRef, useState } from 'react';

/** How long a button says "Copied", in milliseconds. */
const SHOWN_FOR = 2000;

/** Copies text; `isCopied` is true for a moment afterwards. */
export function useCopyToClipboard() {
  const [isCopied, setIsCopied] = useState(false);
  const reset = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);

  /**
   * Answers whether the text was copied, and never throws: on plain http the browser has no
   * `navigator.clipboard`. On `false` the caller tells the person to select and copy the text.
   */
  async function copyToClipboard(text: string): Promise<boolean> {
    if (!text || !navigator.clipboard) return false;
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      console.error('Could not copy', error);
      return false;
    }
    clearTimeout(reset.current);
    reset.current = setTimeout(() => setIsCopied(false), SHOWN_FOR);
    setIsCopied(true);
    return true;
  }

  return { isCopied, copyToClipboard };
}
