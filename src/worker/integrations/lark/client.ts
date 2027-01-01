import type { Env } from '../../env';
import type { McpCall } from '../../platform/definitions';
import { type AccountRow, getBotAccessToken, getUserAccessToken, loadAccount } from './account';
import { hostsOf } from './brand';
import {
  type Brand,
  type LarkApi,
  LarkError,
  type LarkRequest,
  type LarkResponse,
  type LarkUserProfile,
  type PageResult,
  type PaginateOptions,
} from './types';

const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991668, 99991671, 99991677]);
const RATE_LIMIT_CODES = new Set([99991400]);
/** Reading more than this takes more CPU time than a request has on the free plan. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNKNOWN_OUTCOME_HINT =
  'It is not known whether Lark applied this call. If it changes something, check the result before you repeat it.';
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** Validates an Open API path supplied by a tool or the model. */
function validatePath(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/open-apis/')) {
    throw new LarkError('`path` must be an Open API path starting with /open-apis/ (e.g. /open-apis/im/v1/messages)');
  }
  if (path.length > 2048) throw new LarkError('`path` is too long');
  if (path.includes('?') || path.includes('#')) throw new LarkError('Put query parameters in `query`, not in `path`');
  if (/[\s\\]/.test(path) || path.includes('//') || /(^|\/)\.{1,2}(\/|$)/.test(path) || /%2e|%2f|%5c/i.test(path)) {
    throw new LarkError('`path` contains invalid segments');
  }
  if (!/^[A-Za-z0-9\-._~!$&'()*+,;=:@/%]+$/.test(path))
    throw new LarkError('`path` contains invalid characters; URL-encode path parameters');
  const placeholder = /\/:([A-Za-z_][A-Za-z0-9_]*)/.exec(path);
  if (placeholder) throw new LarkError(`Replace the path placeholder :${placeholder[1]} with an actual value`);
  return path;
}

function buildUrl(openBase: string, req: LarkRequest): URL {
  const url = new URL(openBase + validatePath(req.path));
  for (const [k, v] of Object.entries(req.query ?? {})) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, String(item));
    else url.searchParams.set(k, String(v));
  }
  return url;
}

/** Returns null when the answer is larger than `max`. */
async function readLimited(resp: Response, max: number): Promise<string | null> {
  if (!resp.body) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of resp.body) {
    total += chunk.byteLength;
    // Leaving the loop cancels the rest.
    if (total > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface RawResult {
  status: number;
  logId?: string;
  body: { code?: number; msg?: string; data?: unknown; error?: any; [k: string]: unknown };
}

/**
 * Lark Open API client of the connected account. It repeats a call only when Lark has certainly not applied it: after a
 * refused token and after a rate limit.
 */
export class LarkClient implements LarkApi {
  private constructor(
    private readonly env: Env,
    private readonly background: McpCall['background'],
    private readonly origin: string,
    private row: AccountRow | null,
  ) {}

  static async create({ env, background, origin }: McpCall): Promise<LarkClient> {
    return new LarkClient(env, background, origin, await loadAccount(env));
  }

  get brand(): Brand {
    return this.row?.brand ?? 'lark';
  }

  get openBase(): string {
    return hostsOf(this.env, this.brand).open;
  }

  get webBase(): string {
    return hostsOf(this.env, this.brand).web;
  }

  async me(): Promise<LarkUserProfile> {
    const c = this.row?.status === 'connected' ? this.row : (await getUserAccessToken(this.env, this.background)).row;
    return {
      openId: c.open_id ?? '',
      name: c.user_name ?? '',
      email: c.email ?? undefined,
      avatarUrl: c.avatar_url ?? undefined,
      tenantKey: c.tenant_key ?? undefined,
    };
  }

  async request<T = any>(req: LarkRequest): Promise<LarkResponse<T>> {
    if (!METHODS.has(req.method)) throw new LarkError(`Unsupported HTTP method ${String(req.method)}`);
    const identity = req.identity ?? 'user';
    buildUrl(this.openBase, req); // validate before acquiring tokens
    let auth =
      identity === 'bot' ? await getBotAccessToken(this.env) : await getUserAccessToken(this.env, this.background);
    this.row = auth.row;
    let res = await this.send(req, auth.token);
    if (TOKEN_INVALID_CODES.has(res.body.code ?? 0) || (res.status === 401 && res.body.code !== 0)) {
      auth =
        identity === 'bot'
          ? await getBotAccessToken(this.env, { force: true })
          : await getUserAccessToken(this.env, this.background, { force: true, rejected: auth.token });
      this.row = auth.row;
      res = await this.send(req, auth.token);
    }
    if (RATE_LIMIT_CODES.has(res.body.code ?? 0) || res.status === 429) {
      await new Promise((r) => setTimeout(r, 1000));
      res = await this.send(req, auth.token);
    }
    if (res.body.code !== 0) throw this.toError(res, identity);
    return { code: 0, msg: String(res.body.msg ?? 'success'), data: (res.body.data ?? {}) as T, logId: res.logId };
  }

  async paginate<T = any>(req: LarkRequest, opts: PaginateOptions = {}): Promise<PageResult<T>> {
    const itemsKey = opts.itemsKey ?? 'items';
    const maxPages = Math.min(Math.max(opts.maxPages ?? 5, 1), 20);
    const items: T[] = [];
    let pageToken = opts.pageToken;
    for (let page = 0; page < maxPages; page++) {
      const remaining = opts.maxItems ? opts.maxItems - items.length : undefined;
      const pageSize =
        opts.pageSize !== undefined && remaining !== undefined
          ? Math.min(opts.pageSize, remaining)
          : (opts.pageSize ?? remaining);
      const query = {
        ...req.query,
        ...(pageSize ? { page_size: pageSize } : {}),
        ...(pageToken ? { page_token: pageToken } : {}),
      };
      const res = await this.request<Record<string, unknown>>({ ...req, query });
      const data = res.data ?? {};
      const pageItems = Array.isArray(data[itemsKey]) ? (data[itemsKey] as T[]) : [];
      items.push(...pageItems);
      const next = (data.page_token ?? data.next_page_token) as string | undefined;
      const hasMore = Boolean(data.has_more) && Boolean(next);
      if (!hasMore || (opts.maxItems && items.length >= opts.maxItems)) {
        return {
          items: opts.maxItems ? items.slice(0, opts.maxItems) : items,
          hasMore,
          pageToken: hasMore ? next : undefined,
        };
      }
      pageToken = next;
    }
    return { items, hasMore: true, pageToken };
  }

  private async send(req: LarkRequest, token: string): Promise<RawResult> {
    const url = buildUrl(this.openBase, req);
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const init: RequestInit = { method: req.method, headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) };
    if (req.body !== undefined && req.method !== 'GET') {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      init.body = JSON.stringify(req.body);
    }
    let resp: Response;
    try {
      resp = await fetch(url.toString(), init);
    } catch {
      throw new LarkError('Lark did not answer.', { outcome: 'unknown', hint: UNKNOWN_OUTCOME_HINT });
    }
    const logId = resp.headers.get('x-tt-logid') ?? undefined;
    const unreadable = (problem: string) => {
      // A refused request was not applied. After anything else nobody knows.
      const refused = resp.status >= 300 && resp.status < 500;
      return new LarkError(`Lark returned ${problem} (HTTP ${resp.status}).`, {
        httpStatus: resp.status,
        logId,
        ...(refused ? {} : { outcome: 'unknown', hint: UNKNOWN_OUTCOME_HINT }),
      });
    };
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel();
      throw unreadable('an unexpected redirect');
    }
    const type = (resp.headers.get('Content-Type') ?? '').toLowerCase();
    if (!type.includes('json')) {
      await resp.body?.cancel();
      throw unreadable(`non-JSON content, which this server does not support: ${type || 'unknown type'}`);
    }
    let text: string | null;
    try {
      text = await readLimited(resp, MAX_RESPONSE_BYTES);
    } catch {
      throw unreadable('an answer that broke off');
    }
    if (text === null) throw unreadable(`more than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB. Ask for less`);
    let body: RawResult['body'];
    try {
      body = JSON.parse(text);
    } catch {
      throw unreadable('invalid JSON');
    }
    if (typeof body.code !== 'number') body.code = resp.ok ? 0 : resp.status;
    return { status: resp.status, logId: logId ?? body.error?.log_id, body };
  }

  private toError(res: RawResult, identity: string): LarkError {
    const code = res.body.code ?? -1;
    const violations: Array<{ subject?: string }> = Array.isArray(res.body.error?.permission_violations)
      ? res.body.error.permission_violations
      : [];
    const missing = [
      ...new Set(violations.map((v) => v.subject).filter((s): s is string => typeof s === 'string' && s.length > 0)),
    ];
    const err = new LarkError(`Lark API error ${code}: ${String(res.body.msg ?? 'request failed')}`, {
      code,
      httpStatus: res.status,
      logId: res.logId,
      missingScopes: missing,
      ...(res.status >= 500 ? { outcome: 'unknown', hint: UNKNOWN_OUTCOME_HINT } : {}),
    });
    if (err.lacksPermission) {
      const list = missing.length ? missing.join(' ') : 'the permission named in the error';
      err.hint =
        identity === 'bot'
          ? `The Lark app lacks ${list} for the bot identity. Retry as the user, or enable the permission for the app in the Lark developer console.`
          : `The connected account has not granted ${list}. Ask the owner to open ${this.origin}/apps?add_scopes=${encodeURIComponent(missing.join(' '))} and click “Reauthorize”, then retry.`;
    } else if (RATE_LIMIT_CODES.has(code) || res.status === 429) {
      err.hint = 'Lark rate limit reached; wait a few seconds before retrying.';
    } else if (!err.hint && typeof res.body.error?.troubleshooter === 'string') {
      err.hint = `Troubleshooting: ${res.body.error.troubleshooter}`;
    }
    return err;
  }
}
