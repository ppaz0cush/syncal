/** An error whose message is safe to show to the user and to store in run history. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export type IntegrationErrorKind =
  | 'auth' // credentials rejected or revoked
  | 'permission' // valid credentials without access to the resource
  | 'not_found'
  | 'rate_limited'
  | 'invalid_request'
  | 'unavailable' // 5xx
  | 'network'
  | 'timeout'
  | 'bad_response' // unexpected or unreadable response
  | 'budget'; // this invocation used up its external calls; nothing was sent

/**
 * A failed call to an external service.
 *
 * `outcome` answers the question that matters for writes: could the request have been applied?
 * - not_applied: certainly not, so retrying is safe.
 * - unknown: it may have been applied; verify before retrying.
 *
 * Messages are written by us. Never put upstream text in them: TickTick echoes the token in 401 bodies.
 */
export class IntegrationError extends AppError {
  constructor(
    readonly service: string,
    readonly kind: IntegrationErrorKind,
    readonly outcome: 'not_applied' | 'unknown',
    message: string,
    readonly httpStatus: number | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`${service.toLowerCase()}_${kind}`, message, 502);
    this.name = 'IntegrationError';
  }
}

export interface SafeError {
  code: string;
  message: string;
}

/** Converts anything thrown into text that is safe to store and show. Unexpected errors stay generic. */
export function toSafeError(error: unknown): SafeError {
  if (error instanceof AppError) return { code: error.code, message: error.message };
  return { code: 'internal_error', message: 'Unexpected internal error. See the Worker logs for details.' };
}

/** Logs unexpected errors by name and stack only; expected errors are already recorded where they occur. */
export function logUnexpected(scope: string, error: unknown): void {
  if (error instanceof AppError) return;
  const detail = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : {};
  console.error(JSON.stringify({ level: 'error', scope, ...detail }));
}
