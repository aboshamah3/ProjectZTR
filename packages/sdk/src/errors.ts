export type ErrorCode =
  | 'invalid_input'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'approval_required'
  | 'blocked_by_policy'
  | 'tool_inactive'
  | 'tool_incompatible'
  | 'auth_expired'
  | 'throttled'
  | 'quota_exhausted'
  | 'budget_exceeded'
  | 'unavailable'
  | 'partial'
  | 'outcome_unknown'
  | 'invalid_credentials'
  | 'needs_key';

export const HTTP_STATUS: Record<ErrorCode, number> = {
  invalid_input: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  approval_required: 202,
  blocked_by_policy: 403,
  tool_inactive: 404,
  tool_incompatible: 409,
  auth_expired: 401,
  throttled: 429,
  quota_exhausted: 429,
  /** A spend cap (per run, hour, day or month, or the run's execution budget) would be passed. */
  budget_exceeded: 402,
  unavailable: 503,
  partial: 207,
  outcome_unknown: 502,
  /** A provider rejected the stored key (HTTP 401/403 upstream). */
  invalid_credentials: 401,
  /** The tool's chosen provider needs an API key that is not set yet. */
  needs_key: 409,
};

export class ZtrError extends Error {
  code: ErrorCode;
  details?: unknown;
  httpStatus: number;

  constructor(code: ErrorCode, message?: string, details?: unknown) {
    super(message ?? code);
    this.name = 'ZtrError';
    this.code = code;
    this.details = details;
    this.httpStatus = HTTP_STATUS[code];
  }

  toBody(): { error: { code: ErrorCode; message: string; details?: unknown } } {
    const error: { code: ErrorCode; message: string; details?: unknown } = {
      code: this.code,
      message: this.message,
    };
    if (this.details !== undefined) error.details = this.details;
    return { error };
  }
}

/** Who to get a key from when a tool is `needs_key`. */
export interface NeedsKeyDetails {
  toolId: string;
  /** The provider waiting for a key (the recommended one unless another was chosen explicitly). */
  providerId: string | null;
  /** The vendor's https sign-up page, when the manifest declares one. */
  signupUrl: string | null;
  /** The tool's state reason (e.g. `API key required`, `AI key required`). */
  reason?: string;
  /**
   * The credential to save the key under: the vendor key `vendor.<vendor>`, which serves that
   * vendor's provider in every tool. Omitted when unknown.
   */
  credentialName?: string | null;
}

/**
 * The `needs_key` error a tool's actions and capabilities raise while its provider has no key.
 * The message and details name the provider and its `signupUrl`; another provider is never chosen.
 */
export function needsKeyError(d: NeedsKeyDetails): ZtrError {
  const who = d.providerId ? `provider "${d.providerId}"` : 'its provider';
  const where = d.signupUrl ? `; get a key at ${d.signupUrl}` : '';
  const save = d.credentialName ? `; save it as ${d.credentialName}` : '';
  return new ZtrError('needs_key', `tool "${d.toolId}" needs an API key for ${who}${where}${save}`, {
    toolId: d.toolId,
    providerId: d.providerId,
    signupUrl: d.signupUrl,
    ...(d.credentialName ? { credentialName: d.credentialName } : {}),
    ...(d.reason !== undefined ? { reason: d.reason } : {}),
  });
}
