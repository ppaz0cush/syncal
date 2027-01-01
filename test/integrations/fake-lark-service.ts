import { vi } from 'vitest';

type Handler = (body: Record<string, any>, url: URL) => Response | Promise<Response>;

const PROFILE = { open_id: 'ou_1', name: 'Test User', email: 'me@example.test', tenant_key: 't_1' };

/** Lark's sign-in and a few of its APIs, in memory. Like the real one, it accepts every refresh token only once. */
export class FakeLarkService {
  readonly calls: { method: string; path: string; host: string; body: Record<string, any> }[] = [];
  /** What the user has done in Lark so far. */
  confirmed = false;
  brand: 'lark' | 'feishu' = 'lark';
  refreshToken = '';
  private issued = 0;
  private readonly overrides = new Map<string, Handler>();

  /** `others` answers requests to every other service. */
  constructor(private readonly others?: typeof fetch) {
    vi.stubGlobal('fetch', this.fetch);
  }

  /** Answers one path differently from now on. */
  on(path: string, handler: Handler): this {
    this.overrides.set(path, handler);
    return this;
  }

  off(path: string): void {
    this.overrides.delete(path);
  }

  count = (path: string): number => this.calls.filter((call) => call.path === path).length;

  tokens(): Record<string, unknown> {
    this.issued++;
    this.refreshToken = `REFRESH_${this.issued}`;
    return {
      access_token: `ACCESS_${this.issued}`,
      expires_in: 7200,
      refresh_token: this.refreshToken,
      refresh_token_expires_in: 604_800,
      scope: 'offline_access',
    };
  }

  private readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (this.others && !/\.(larksuite\.com|feishu\.cn)$/.test(url.host)) return this.others(input, init);
    const text = typeof init.body === 'string' ? init.body : '';
    const body = text.startsWith('{') ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
    this.calls.push({ method: init.method ?? 'GET', path: url.pathname, host: url.host, body });
    const handler = this.overrides.get(url.pathname);
    return handler ? handler(body, url) : Response.json(this.answer(url, body));
  };

  private answer(url: URL, body: Record<string, any>): object {
    switch (url.pathname) {
      case '/oauth/v1/app/registration':
        if (body.action === 'begin')
          return { device_code: 'DEVICE_1', user_code: 'USER-1', interval: 5, expire_in: 600 };
        if (!this.confirmed) return { error: 'authorization_pending' };
        if (!url.host.endsWith(this.brand === 'lark' ? 'larksuite.com' : 'feishu.cn')) {
          return { user_info: { tenant_brand: this.brand } };
        }
        return { client_id: 'cli_1', client_secret: 'APP_SECRET', user_info: { tenant_brand: this.brand } };
      case '/lark-cli/apis/scopes.json':
        return {};
      case '/oauth/v1/device_authorization':
        return {
          device_code: 'DEVICE_2',
          verification_uri_complete: 'https://accounts.example/confirm',
          interval: 5,
          expires_in: 240,
        };
      case '/oauth/v3/token':
        if (body.grant_type === 'client_credentials') return { access_token: 'BOT_1', expires_in: 7200 };
        if (body.grant_type !== 'refresh_token')
          return this.confirmed ? this.tokens() : { error: 'authorization_pending' };
        return body.refresh_token === this.refreshToken ? { code: 0, ...this.tokens() } : { code: 20064, msg: 'used' };
      case '/open-apis/authen/v1/user_info':
        return { code: 0, data: PROFILE };
      case '/oauth/v1/revoke':
        return {};
      default:
        return { code: 0, data: {} };
    }
  }
}
