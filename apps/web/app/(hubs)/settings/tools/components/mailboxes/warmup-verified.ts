/**
 * Email-deliverability providers whose warm-up is switched on and off here. For any other the page has no
 * switch, only the line "Warm-up is managed in <provider>'s dashboard".
 */
const WARMUP_VERIFIED: Readonly<Record<string, boolean>> = { mailreach: false, 'warmup-inbox': false };

/** The email-deliverability tool that owns warm-up. */
export const DELIVERABILITY_TOOL = 'email-deliverability';

export function warmupVerified(providerId: string | null | undefined): boolean {
  return !!providerId && WARMUP_VERIFIED[providerId] === true;
}
