import type { z } from 'zod';
import { IntegrationError, type IntegrationErrorKind } from './errors';

/**
 * Workers Free allows 50 external subrequests per invocation. One budget is shared by every client
 * created in the same invocation, so a run stops cleanly and continues in a follow-up run.
 */
export class CallBudget {
  constructor(public remaining = 45) {}

  take(service: string): void {
    if (this.remaining <= 0) {
      throw new IntegrationError(
        service,
        'budget',
        'not_applied',
        'The limit of external requests per run was reached. The rest continues in the next run.',
      );
    }
    this.remaining--;
  }
}

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  json?: unknown;
  /**
   * True when repeating the request has no additional effect (reads, including POST queries).
   * Only idempotent requests are retried automatically.
   */
  idempotent: boolean;
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  /** Parsed JSON, or null for an empty body. Treat as untrusted input and validate it. */
  body: unknown;
}

export interface HttpClientOptions {
  service: string;
  budget: CallBudget;
  /** Maps a service-specific error body to a more precise kind. Must not return upstream text. */
  classify?: (status: number, body: unknown) => IntegrationErrorKind | null;
  /** Lets the platform mark a connection whose credentials stopped working. Pass IntegrationContext.onError. */
  onError?: (error: IntegrationError) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 20_000;

const MESSAGES: Record<IntegrationErrorKind, (service: string) => string> = {
  auth: (s) => `${s} rejected the credentials. Update the connection with a valid token.`,
  permission: (s) => `${s} denied access. Check what the token is allowed to use.`,
  not_found: (s) => `${s} could not find the requested item, or the connection has no access to it.`,
  rate_limited: (s) => `${s} is limiting requests. Try again in a few minutes.`,
  invalid_request: (s) => `${s} rejected the request as invalid.`,
  unavailable: (s) => `${s} is temporarily unavailable.`,
  network: (s) => `${s} could not be reached.`,
  timeout: (s) => `${s} did not answer in time.`,
  bad_response: (s) => `${s} returned an unexpected response.`,
  budget: () => 'The limit of external requests per run was reached.',
};

function kindForStatus(status: number): IntegrationErrorKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 404) return 'not_found';
  if (status === 408) return 'timeout';
  if (status === 429 || status === 529) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  if (status >= 400) return 'invalid_request';
  return 'bad_response';
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

/** Minimal JSON client with timeouts, a call budget, safe errors and retries for idempotent requests. */
export class HttpClient {
  constructor(private readonly options: HttpClientOptions) {}

  async request(request: HttpRequest): Promise<HttpResponse> {
    try {
      return await this.requestWithRetries(request);
    } catch (error) {
      if (error instanceof IntegrationError) await this.options.onError?.(error);
      throw error;
    }
  }

  private async requestWithRetries(request: HttpRequest): Promise<HttpResponse> {
    const sleep = this.options.sleep ?? ((ms: number) => scheduler.wait(ms));
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.send(request);
      } catch (error) {
        if (!(error instanceof IntegrationError) || !request.idempotent || attempt >= MAX_ATTEMPTS) throw error;
        if (!['rate_limited', 'unavailable', 'network', 'timeout'].includes(error.kind)) throw error;
        const wait = error.retryAfterMs ?? 500 * 2 ** attempt;
        if (wait > MAX_RETRY_WAIT_MS) throw error;
        await sleep(wait);
      }
    }
  }

  private async send(request: HttpRequest): Promise<HttpResponse> {
    const { service, budget, classify } = this.options;
    budget.take(service);

    let response: Response;
    let text: string;
    try {
      response = await fetch(request.url, {
        method: request.method,
        headers: {
          Accept: 'application/json',
          ...(request.json === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...request.headers,
        },
        ...(request.json === undefined ? {} : { body: JSON.stringify(request.json) }),
        // Never forward an Authorization header to another host.
        redirect: 'manual',
        signal: AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      text = await response.text();
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw this.error(timedOut ? 'timeout' : 'network', 'unknown');
    }

    let body: unknown = null;
    let parsed = true;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        parsed = false;
      }
    }

    if (response.ok) {
      if (!parsed) throw this.error('bad_response', 'unknown', response.status);
      return { status: response.status, body };
    }

    const kind = (parsed ? classify?.(response.status, body) : null) ?? kindForStatus(response.status);
    // A 4xx was refused before being applied. 408, 5xx and redirects leave the outcome open.
    const refused = response.status >= 400 && response.status < 500 && response.status !== 408;
    throw this.error(
      kind,
      refused ? 'not_applied' : 'unknown',
      response.status,
      parseRetryAfter(response.headers.get('Retry-After')),
    );
  }

  /** Validates the content of a response against what the service documents. */
  parse<Schema extends z.ZodType>(schema: Schema, body: unknown): z.infer<Schema> {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw this.badResponse();
    return parsed.data;
  }

  /** For a successful response with content that the service does not document. */
  badResponse(): IntegrationError {
    return this.error('bad_response', 'unknown');
  }

  private error(
    kind: IntegrationErrorKind,
    outcome: 'not_applied' | 'unknown',
    status: number | null = null,
    retryAfterMs: number | null = null,
  ): IntegrationError {
    const { service } = this.options;
    return new IntegrationError(service, kind, outcome, MESSAGES[kind](service), status, retryAfterMs);
  }
}
