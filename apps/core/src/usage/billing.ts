// What a provider's calls are paid with: money, or the credits of a plan the workspace already pays for.
import { providerBilling, type ManifestV1 } from '@ztr/sdk';

export type Billing = 'money' | 'credits';

/**
 * The billing of provider `providerId`, from its tool's manifest (`providerBilling`). Read leniently, because the
 * manifest may come from an older or a newer release: only the word `credits` means credits, everything else is
 * money. So is `none`: such a call costs 0, whatever it is written as.
 */
export function billingOf(manifest: unknown, providerId: string): Billing {
  const providers = (manifest as { providers?: unknown } | null | undefined)?.providers;
  if (!Array.isArray(providers)) return 'money';
  const known = { providers: providers.filter(Boolean) } as Pick<ManifestV1, 'providers'>;
  return providerBilling(known, providerId) === 'credits' ? 'credits' : 'money';
}
