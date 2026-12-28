// Public tool pages (`GET /p/:slug`): a tool whose entry exports `renderPage` gets one
// renderer here, keyed by tool id (the tool loader registers and removes it). The route parses
// the slug (`<toolId>.<workspaceId>.<key>`, see `toolPageSlug` in @ztr/sdk), opens the
// workspace transaction and calls the renderer; unknown tools, workspaces or keys answer 404.
import type { PageRequest, PageResponse } from '@ztr/sdk';
import type { Tx } from '@ztr/db';

/** Renders one page inside the slug's workspace transaction; `null` means not found. */
export type PageRenderer = (tx: Tx, workspaceId: string, req: PageRequest) => Promise<PageResponse | null>;

export class PageRegistry {
  private readonly renderers = new Map<string, PageRenderer>();

  /**
   * Registers the tool's renderer (replacing an older one, as a tool upgrade does) and returns
   * the function that removes it; that function is a no-op once a newer renderer replaced it.
   */
  register(toolId: string, render: PageRenderer): () => void {
    this.renderers.set(toolId, render);
    return () => {
      if (this.renderers.get(toolId) === render) this.renderers.delete(toolId);
    };
  }

  renderer(toolId: string): PageRenderer | null {
    return this.renderers.get(toolId) ?? null;
  }
}

/** The process-wide registry the tool loader and `mountIngress` share by default. */
export const toolPages = new PageRegistry();
