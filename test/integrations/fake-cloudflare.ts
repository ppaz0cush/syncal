/**
 * In-memory Cloudflare account for tests. Install it with `vi.stubGlobal('fetch', cloudflare.fetch)`.
 * It follows what the real API does: lists come in pages, a rejected token gets status 403, errors of the GraphQL
 * analytics arrive with status 200, and the settings of a Worker contain its variables in plain text.
 */
import { json } from './fake-services';

export const CLOUDFLARE_TOKEN = 'cloudflare_test_secret_value';
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
/** The value of a variable of another app. It must never leave the integration. */
export const PLAIN_TEXT = 'plain-text-variable-of-another-app';

type Json = Record<string, any>;

/** A row of the analytics. `at` is when it was measured, by default the date in its dimensions. */
type UsageRow = Json & { at?: string };

const BASE = '/client/v4';
const ACCOUNT = `/accounts/${ACCOUNT_ID}/`;
const denied = (status = 403) => json({ success: false, errors: [{ code: 10000, message: 'upstream detail' }] }, status);

export class FakeCloudflare {
  /** Such as "GET d1/database", or "POST graphql". */
  readonly requests: string[] = [];
  readonly queries: string[] = [];
  mostAtOnce = 0;
  accounts: Json[] = [{ id: ACCOUNT_ID, name: 'Personal' }];
  /** By path. */
  lists: Record<string, Json[]> = {
    'workers/scripts': [],
    'workers/durable_objects/namespaces': [],
    workflows: [],
    'pages/projects': [],
    'd1/database': [],
    'storage/kv/namespaces': [],
    queues: [],
    'vectorize/v2/indexes': [],
    'hyperdrive/configs': [],
    subscriptions: [],
  };
  /** By name of the dataset. */
  usage: Record<string, UsageRow[]> = {};
  private readonly settings = new Map<string, Json[]>();
  private readonly schedules = new Map<string, number>();
  private readonly answers: { route: RegExp; respond: () => Response }[] = [];
  private active = 0;

  addWorker(name: string, { bindings = [], crons = 0 }: { bindings?: Json[]; crons?: number } = {}): void {
    this.lists['workers/scripts']!.push({ id: name, handlers: ['fetch'] });
    this.settings.set(name, [{ type: 'plain_text', name: 'SECRET', text: PLAIN_TEXT }, ...bindings]);
    this.schedules.set(name, crons);
  }

  addProject(name: string, project: Json = {}, deployments: Json[] = []): void {
    const envVars = { SECRET: { type: 'plain_text', value: PLAIN_TEXT } };
    this.lists['pages/projects']!.push({ name, latest_deployment: deployments[0] ?? null, ...project });
    this.lists[`pages/projects/${name}/deployments`] = deployments.map((entry) => ({ ...entry, env_vars: envVars }));
  }

  /** Changes the answer to all matching requests. */
  answer(route: RegExp, respond: () => Response): void {
    this.answers.push({ route, respond });
  }

  deny(route: RegExp): void {
    this.answer(route, () => denied());
  }

  count(route: RegExp): number {
    return this.requests.filter((request) => route.test(request)).length;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== 'cloudflare.test') throw new Error(`Unexpected request to ${url.hostname}`);
    this.mostAtOnce = Math.max(this.mostAtOnce, ++this.active);
    const query = request.method === 'POST' ? ((await request.json()) as { query: string }).query : null;
    await scheduler.wait(1);
    this.active--;

    const path = url.pathname.replace(BASE, '').replace(ACCOUNT, '').replace(/^\//, '');
    const route = `${request.method} ${path}`;
    this.requests.push(route);
    if (query !== null) this.queries.push(query);
    if (request.headers.get('Authorization') !== `Bearer ${CLOUDFLARE_TOKEN}`) {
      return json({ success: false, errors: [{ code: 9109, message: 'Invalid access token' }] }, 403);
    }
    const custom = this.answers.find((answer) => answer.route.test(query === null ? route : `${route} ${query}`));
    if (custom) return custom.respond();
    if (query !== null) return this.analyse(query);
    if (path === 'accounts') return json({ success: true, result: this.accounts });
    return this.read(decodeURIComponent(path), url.searchParams);
  };

  private read(path: string, query: URLSearchParams): Response {
    const list = this.lists[path];
    if (list) {
      const size = Number(query.get('per_page') ?? 1000);
      const start = (Number(query.get('page') ?? 1) - 1) * size;
      const result = list.slice(start, start + size);
      return json({ success: true, result, result_info: { total_count: list.length, per_page: size } });
    }
    const [, name = '', part] = /^workers\/scripts\/(.+)\/(settings|schedules)$/.exec(path) ?? [];
    if (part === 'settings') return json({ success: true, result: { bindings: this.settings.get(name) } });
    if (part === 'schedules') {
      const schedules = Array.from({ length: this.schedules.get(name)! }, () => ({ cron: '*/5 * * * *' }));
      return json({ success: true, result: { schedules } });
    }
    return json({ success: false, errors: [{ code: 7003, message: 'upstream detail' }] }, 404);
  }

  private analyse(query: string): Response {
    const datasets = query.matchAll(/(\w+): (\w+)\(limit: (\d+), filter: \{ date(?:time)?_geq: "([^"]+)" \}\)/g);
    const account: Json = {};
    for (const [, alias, dataset, limit, since] of datasets) {
      const rows = (this.usage[dataset!] ?? []).filter(
        ({ at, dimensions }) => Date.parse(at ?? dimensions.date) >= Date.parse(since!),
      );
      account[alias!] = rows.slice(0, Number(limit));
    }
    return json({ data: { viewer: { accounts: [account] } }, errors: null });
  }
}
