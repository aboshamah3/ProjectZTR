import { notFound } from 'next/navigation';

/**
 * Development only: every installed 21st component (components/ui/x21) in a grid, light or dark.
 * In production it is a 404, and the grid is imported only inside the development branch so the
 * production build drops it.
 */
export default async function DevBlocksPage() {
  if (process.env.NODE_ENV !== 'production') {
    const { BlocksGrid } = await import('./blocks-grid');
    return <BlocksGrid />;
  }
  notFound();
}
