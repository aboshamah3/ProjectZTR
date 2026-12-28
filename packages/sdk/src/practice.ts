// Practice runs: a process that was started for tests can put made-up services in the place of a tool's real
// ones, so that nothing leaves the process. Only code that Node loads before core (`node --import`) sets this.
// There is no setting, request or database value for it, and a production process refuses it.
import type { ProviderImpl } from './capabilities.js';

/** Gets the tool id and its real providers, and returns the providers the tool uses instead. */
export type PracticeProviders = (toolId: string, providers: Record<string, ProviderImpl>) => Record<string, ProviderImpl>;

/** On `globalThis` under a shared symbol, because every packed tool carries a copy of this file of its own. */
const KEY = Symbol.for('ztr.practice.providers');
const shared = globalThis as { [KEY]?: PracticeProviders | undefined };

function refuseInProduction(): void {
  if (process.env.NODE_ENV === 'production') throw new Error('practice providers are refused when NODE_ENV is production');
}

/** Replaces the providers of every tool loaded after this call; `null` ends it. */
export function setPracticeProviders(replace: PracticeProviders | null): void {
  if (replace) refuseInProduction();
  shared[KEY] = replace ?? undefined;
}

/** The providers a tool registers: its real ones, unless this process practises. */
export function practiceProviders(toolId: string, providers: Record<string, ProviderImpl>): Record<string, ProviderImpl> {
  const replace = shared[KEY];
  if (!replace) return providers;
  refuseInProduction();
  return replace(toolId, providers);
}
