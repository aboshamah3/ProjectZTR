'use client';

import { useRef, useState, type ChangeEvent, type DragEvent, type InputHTMLAttributes } from 'react';

interface FileUploadOptions {
  /** As the `accept` attribute of a file field: endings (`.csv`) and types (`text/csv`, `image/*`). */
  accept?: string;
  /** In bytes. */
  maxSize?: number;
  onFilesAdded?: (added: { file: File }[]) => void;
}

const SIZE_UNITS = ['Bytes', 'KB', 'MB', 'GB', 'TB'];

/** "1.5KB", "20MB": at most two decimals. */
export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 Bytes';
  const step = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), SIZE_UNITS.length - 1);
  return `${Number((bytes / 1024 ** step).toFixed(2))}${SIZE_UNITS[step]}`;
}

function isAccepted(file: File, accept: string): boolean {
  return accept.split(',').some((entry) => {
    const kind = entry.trim().toLowerCase();
    if (kind.startsWith('.')) return file.name.toLowerCase().endsWith(kind);
    if (kind.endsWith('/*')) return file.type.startsWith(kind.slice(0, -1));
    return file.type === kind;
  });
}

/** Why a file cannot be taken, in words for the person; null when it can. */
function refusal(file: File, { accept, maxSize = Infinity }: FileUploadOptions): string | null {
  if (file.size > maxSize) return `File exceeds the maximum size of ${formatBytes(maxSize)}.`;
  if (accept && !isAccepted(file, accept)) return `File "${file.name}" is not an accepted file type.`;
  return null;
}

/** Cancelled, a drag event is ours; otherwise the browser leaves the page to open the file. */
function claim(event: DragEvent<HTMLElement>) {
  event.preventDefault();
  event.stopPropagation();
}

/**
 * One file from the person, chosen in the file window or dropped on an area. Put `getInputProps()` on
 * a file field and the four `handleDrag…`/`handleDrop` handlers on the area around it.
 */
export function useFileUpload(options: FileUploadOptions = {}) {
  const input = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  /** Empties the field: a browser reports no change when the same file is chosen twice in a row. */
  function clearFiles() {
    if (input.current) input.current.value = '';
  }

  function take(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    const problem = refusal(file, options);
    setErrors(problem ? [problem] : []);
    if (!problem) options.onFilesAdded?.([{ file }]);
    clearFiles();
  }

  return [
    { isDragging, errors },
    {
      clearFiles,
      clearErrors: () => setErrors([]),
      openFileDialog: () => input.current?.click(),
      getInputProps: (props: InputHTMLAttributes<HTMLInputElement> = {}) => ({
        accept: options.accept,
        ...props,
        type: 'file',
        ref: input,
        onChange: (event: ChangeEvent<HTMLInputElement>) => take(event.target.files),
      }),
      handleDragEnter: (event: DragEvent<HTMLElement>) => {
        claim(event);
        setIsDragging(true);
      },
      handleDragOver: claim,
      handleDragLeave: (event: DragEvent<HTMLElement>) => {
        claim(event);
        // Moving onto something inside the area also "leaves" it.
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsDragging(false);
      },
      handleDrop: (event: DragEvent<HTMLElement>) => {
        claim(event);
        setIsDragging(false);
        if (!input.current?.disabled) take(event.dataTransfer.files);
      },
    },
  ] as const;
}
