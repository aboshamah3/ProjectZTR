// Which tool's provider answered a routed capability call (tools/router.ts attaches it to
// the object capabilities it returns). Its own file so `sequence/delegate.ts` can read it without
// importing the router.

export const SERVED_BY = Symbol('ztr.capability.servedBy');

/**
 * The tool whose provider answered the last successful call of an object capability returned
 * by `resolveCapability` (after any fallback); null before the first call or for anything else.
 * `sequence.delegate` records it as the owner of the campaign it handed people to.
 */
export function capabilityServedBy(capability: unknown): string | null {
  const f = (capability as { [SERVED_BY]?: unknown } | null | undefined)?.[SERVED_BY];
  return typeof f === 'function' ? ((f as () => string | null)() ?? null) : null;
}
