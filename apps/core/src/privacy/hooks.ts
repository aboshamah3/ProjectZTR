// Tool privacy hooks: how tool-owned data joins a person export and an erasure. Core keeps
// the list empty; the tool loader registers each loaded tool's hooks.
import type { Tx } from '@ztr/db';

export interface PrivacyHookQuery {
  workspaceId: string;
  /** The surviving person id. */
  personId: string;
  /** The person plus every id merged into them. */
  personIds: string[];
}

export interface PrivacyHook {
  toolId: string;
  /** Tool rows about the person, JSON-safe. Runs in the export's workspace transaction. */
  exportPerson?(tx: Tx, q: PrivacyHookQuery): Promise<unknown>;
  /** Deletes tool rows about the person; returns how many (void counts as 0). Runs in the step's transaction. */
  purgePerson?(tx: Tx, q: PrivacyHookQuery): Promise<number | void>;
}

export interface PrivacyHookList {
  list(): readonly PrivacyHook[];
  /** Adds a hook; returns a function that removes it again. */
  register(hook: PrivacyHook): () => void;
}

export function createPrivacyHookList(initial: readonly PrivacyHook[] = []): PrivacyHookList {
  let hooks: PrivacyHook[] = [...initial];
  return {
    list: () => hooks,
    register(hook) {
      hooks = [...hooks, hook];
      return () => {
        hooks = hooks.filter((h) => h !== hook);
      };
    },
  };
}

/** The process-wide list used by the privacy actions and the erasure worker by default. Empty in core. */
export const privacyHooks: PrivacyHookList = createPrivacyHookList();
