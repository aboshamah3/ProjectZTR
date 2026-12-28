'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { copyText } from './copy-text';

export function CopyButton({ text, label, variant = 'outline' }: { text: string; label: string; variant?: 'primary' | 'outline' }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    if (await copyText(text)) setCopied(true);
    else toast.error('Could not copy. Select the text and copy it yourself.');
  }

  return (
    <Button type="button" variant={variant} className="shrink-0" aria-live="polite" onClick={() => void copy()}>
      {copied ? 'Copied' : label}
    </Button>
  );
}
