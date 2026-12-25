/**
 * In-memory Notion and TickTick for tests. Install it with `vi.stubGlobal('fetch', services.fetch)`.
 * It follows the documented behaviour, including the traps: encoded property ids, titles only unless properties are
 * requested, silent limits on lookups, and a TickTick 401 that repeats the token.
 */
import { zonedToInstant } from '../../src/shared/time';

export const NOTION_TOKEN = 'ntn_test_secret_value';
export const TICKTICK_TOKEN = 'tp_test_secret_value';
export const DATA_SOURCE_ID = '11111111-2222-4333-8444-555555555555';
/** Decoded forms. Notion sends them URL-encoded. */
export const PROPERTY_IDS = { expiration: 'ex;p', status: 'st@t', notes: 'note' };

type Json = Record<string, any>;

export interface RecordedRequest {
  /** Such as "POST ticktick/task". */
  route: string;
  query: URLSearchParams;
  headers: Headers;
  body: any;
}

type Handler = (request: RecordedRequest) => Response;
type Interceptor = (normal: () => Response, request: RecordedRequest) => Response | Promise<Response>;

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

/** A failure that is retried without waiting. */
export const failure = (status: number, body: unknown = { message: 'upstream detail' }) => () =>
  json(body, status, { 'Retry-After': '0' });

export const connectionLost = (): never => {
  throw new TypeError('Network connection lost');
};
export const timeout = (): never => {
  throw new DOMException('The operation timed out', 'TimeoutError');
};
/** The request takes effect, but the answer never arrives. */
export const answerLost: Interceptor = (normal) => {
  normal();
  return timeout();
};

export class FakeServices {
  readonly requests: RecordedRequest[] = [];
  readonly notion = new FakeNotion();
  readonly ticktick: FakeTickTick;
  private interceptors: { route: RegExp; respond: Interceptor; left: number }[] = [];

  constructor(now: () => number) {
    this.ticktick = new FakeTickTick(now);
  }

  /** Changes the answer to the next matching requests. */
  intercept(route: string | RegExp, respond: Interceptor, times = Infinity): void {
    const pattern = typeof route === 'string' ? new RegExp(`^${route}$`) : route;
    this.interceptors.push({ route: pattern, respond, left: times });
  }

  clearInterceptors(): void {
    this.interceptors = [];
  }

  routes(filter: RegExp = /./): string[] {
    return this.requests.map(({ route }) => route).filter((route) => filter.test(route));
  }

  bodies(route: string): any[] {
    return this.requests.filter((request) => request.route === route).map(({ body }) => body);
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = new Request(input, init);
    const url = new URL(raw.url);
    const service = url.hostname === 'notion.test' ? 'notion' : url.hostname === 'ticktick.test' ? 'ticktick' : null;
    if (!service) throw new Error(`Unexpected request to ${url.hostname}`);
    const text = await raw.text();
    const request: RecordedRequest = {
      route: `${raw.method} ${service}${url.pathname.replace(service === 'notion' ? '/v1' : '/open/v1', '')}`,
      query: url.searchParams,
      headers: raw.headers,
      body: text === '' ? null : JSON.parse(text),
    };
    this.requests.push(request);

    const normal = () => (service === 'notion' ? this.notion.handle(request) : this.ticktick.handle(request));
    const interceptor = this.interceptors.find(({ route, left }) => left > 0 && route.test(request.route));
    if (!interceptor) return normal();
    interceptor.left--;
    return interceptor.respond(normal, request);
  };
}

// --- Notion ---------------------------------------------------------------------------------------

export interface FakeEntry {
  title: string;
  /** A date, a Notion date object, or null when empty. */
  expires: string | { start: string; end?: string | null; time_zone?: string | null } | null;
  status?: string | null;
}

interface FakePage extends FakeEntry {
  id: string;
  created: number;
}

export class FakeNotion {
  pages: FakePage[] = [];
  dataSources: { id: string; name: string }[] = [{ id: DATA_SOURCE_ID, name: 'Time Track' }];
  expirationId = PROPERTY_IDS.expiration;
  expirationType: 'date' | 'formula' | 'rollup' = 'date';
  statusType: 'status' | 'select' | 'multi_select' = 'status';
  statusOptions = ['Active', 'Done', 'Cancelled'];
  /** Current property names. Null when the property was deleted. */
  names: { expiration: string | null; status: string | null } = { expiration: 'Expired', status: 'Status' };
  /** Notion stops a query after this many results and says so. */
  queryCap = 10_000;

  add(entry: Partial<FakeEntry> = {}): FakePage {
    const number = this.pages.length + 1;
    const page = {
      id: `aaaaaaaa-0000-4000-8000-${String(number).padStart(12, '0')}`,
      created: number,
      title: `Entry ${number}`,
      expires: null,
      status: null,
      ...entry,
    };
    this.pages.push(page);
    return page;
  }

  urlOf(page: { id: string }): string {
    return `https://app.notion.com/p/${page.id.replaceAll('-', '')}`;
  }

  readonly handle: Handler = ({ route, headers, query, body }) => {
    if (headers.get('Authorization') !== `Bearer ${NOTION_TOKEN}`) {
      return json({ object: 'error', status: 401, code: 'unauthorized', message: 'API token is invalid.' }, 401);
    }
    if (headers.get('Notion-Version') !== '2026-12-01') return json({ code: 'missing_version' }, 400);
    if (route === 'GET notion/users/me') {
      return json({ object: 'user', type: 'bot', name: 'syncal', bot: { workspace_name: 'Test workspace' } });
    }
    if (route === 'POST notion/search') {
      return paginate(this.dataSources.map(({ id, name }) => this.dataSource(id, name)), body);
    }
    const [, id, action] = /^(?:GET|POST) notion\/data_sources\/([^/]+)(\/query)?$/.exec(route) ?? [];
    const source = this.dataSources.find((candidate) => candidate.id === id);
    if (!source) return json({ object: 'error', code: 'object_not_found' }, 404);
    if (!action) return json(this.dataSource(source.id, source.name));
    return this.query(query.getAll('filter_properties'), body);
  };

  private dataSource(id: string, name: string): Json {
    const { expiration, status } = this.names;
    return {
      object: 'data_source',
      id,
      title: [{ type: 'text', plain_text: name }],
      url: `https://app.notion.com/p/${id.replaceAll('-', '')}`,
      in_trash: false,
      properties: {
        Name: { id: 'title', type: 'title', title: {} },
        Notes: { id: PROPERTY_IDS.notes, type: 'rich_text', rich_text: {} },
        Future: { id: 'futu', type: 'not_invented_yet', not_invented_yet: { any: 'thing' } },
        ...(expiration && {
          [expiration]: {
            id: encodeURIComponent(this.expirationId),
            type: this.expirationType,
            [this.expirationType]: this.expirationType === 'rollup' ? { function: 'latest_date' } : {},
          },
        }),
        ...(status && {
          [status]: {
            id: encodeURIComponent(PROPERTY_IDS.status),
            type: this.statusType,
            [this.statusType]: { options: this.statusOptions.map((option) => ({ name: option })) },
          },
        }),
      },
    };
  }

  private query(selection: string[], body: Json): Response {
    let pages = [...this.pages];
    if (body.filter) {
      const matches = this.condition(body.filter);
      if (!matches) return json({ code: 'validation_error' }, 400);
      pages = pages.filter(matches);
    }
    const sort = body.sorts?.[0];
    if (sort?.property !== undefined && sort.property !== this.names.expiration) {
      return json({ code: 'validation_error' }, 400);
    }
    const rank = (page: FakePage) => (sort?.property ? startOf(page) : page.created);
    pages.sort((a, b) => rank(b) - rank(a));
    const capped = pages.length > this.queryCap;
    const results = pages.slice(0, this.queryCap).map((page) => this.page(page, selection));
    return paginate(results, body, capped ? { type: 'incomplete', incomplete_reason: 'query_result_limit' } : undefined);
  }

  /** Null for a filter that Notion would refuse. */
  private condition(filter: Json, depth = 0): ((page: FakePage) => boolean) | null {
    const compound = filter.and ?? filter.or;
    if (compound) {
      const parts = (compound as Json[]).map((part) => this.condition(part, depth + 1));
      if (depth === 2 || parts.includes(null)) return null;
      return (page) => (filter.and ? parts.every((part) => part!(page)) : parts.some((part) => part!(page)));
    }
    if (filter.property === this.names.expiration && this.expirationType === 'date' && filter.date) {
      const limit = Date.parse(filter.date.on_or_before);
      return (page) => page.expires !== null && startOf(page) <= limit;
    }
    const status = filter.property === this.names.status && filter[this.statusType];
    if (!status) return null;
    if (status.is_empty === true) return (page) => !page.status;
    const other = status[this.statusType === 'multi_select' ? 'does_not_contain' : 'does_not_equal'];
    // Whether an empty value differs from an option is not documented, so the app must not rely on it.
    return this.statusOptions.includes(other) ? (page) => !!page.status && page.status !== other : null;
  }

  private page(page: FakePage, selection: string[]): Json {
    const date = typeof page.expires === 'string' ? { start: page.expires, end: null, time_zone: null } : page.expires;
    const option = page.status ? { id: 'opt', name: page.status, color: 'gray' } : null;
    const all: Record<string, Json> = {
      Name: { id: 'title', type: 'title', title: page.title ? [{ type: 'text', plain_text: page.title }] : [] },
      Notes: { id: PROPERTY_IDS.notes, type: 'rich_text', rich_text: [] },
      ...(this.names.expiration && {
        [this.names.expiration]: {
          id: encodeURIComponent(this.expirationId),
          type: this.expirationType,
          [this.expirationType]: this.expirationType === 'date' ? date : { type: 'date', date },
        },
      }),
      ...(this.names.status && {
        [this.names.status]: {
          id: encodeURIComponent(PROPERTY_IDS.status),
          type: this.statusType,
          [this.statusType]: this.statusType === 'multi_select' ? (option ? [option] : []) : option,
        },
      }),
    };
    const properties = Object.fromEntries(
      Object.entries(all).filter(([, { id }]) => selection.includes(decodeURIComponent(id))),
    );
    return { object: 'page', id: page.id, url: this.urlOf(page), in_trash: false, properties };
  }
}

function startOf({ expires }: FakePage): number {
  if (expires === null) return -Infinity;
  return Date.parse(typeof expires === 'string' ? expires : expires.start);
}

function paginate(items: Json[], body: Json, requestStatus?: Json): Response {
  const start = Number(body.start_cursor ?? 0);
  const end = start + Math.min(body.page_size ?? 100, 100);
  const more = end < items.length;
  return json({
    object: 'list',
    results: items.slice(start, end),
    has_more: more,
    next_cursor: more ? String(end) : null,
    ...(requestStatus && !more ? { request_status: requestStatus } : {}),
  });
}

// --- TickTick -------------------------------------------------------------------------------------

export interface FakeTask {
  id: string;
  projectId: string;
  title: string;
  content: string;
  isAllDay: boolean;
  startDate: string;
  dueDate: string;
  timeZone: string;
  status: number;
  completedTime?: string;
}

const INBOX = 'inbox1001';
const LIST_LIMIT = 200;

export class FakeTickTick {
  tasks: FakeTask[] = [];
  timeZone = 'Asia/Ho_Chi_Minh';
  private lastId = 0;

  constructor(private readonly now: () => number) {}

  /** Adds an unrelated or prepared task. */
  add(task: Partial<FakeTask> & { day?: string } = {}): FakeTask {
    const { day = '2027-01-03', ...fields } = task;
    const date = formatDate(zonedToInstant(day, '00:00', this.timeZone));
    const added = {
      id: `task-${++this.lastId}`,
      projectId: INBOX,
      title: 'Something else',
      content: '',
      isAllDay: true,
      startDate: date,
      dueDate: date,
      timeZone: this.timeZone,
      status: 0,
      ...fields,
    };
    this.tasks.push(added);
    return added;
  }

  complete(task: FakeTask, status = 2): void {
    task.status = status;
    task.completedTime = formatDate(this.now());
  }

  readonly handle: Handler = ({ route, headers, body }) => {
    const token = headers.get('Authorization')?.replace('Bearer ', '');
    if (token !== TICKTICK_TOKEN) {
      return json({ error: 'invalid_token', error_description: `Invalid access token: ${token}` }, 401);
    }
    switch (route) {
      case 'POST ticktick/task':
        return json(
          this.add({
            ...body,
            projectId: body.projectId ?? INBOX,
            startDate: formatDate(parseDate(body.startDate)),
            dueDate: formatDate(parseDate(body.dueDate)),
          }),
        );
      case 'GET ticktick/project':
        return json([{ id: 'list-1', name: 'Errands' }]);
      case 'POST ticktick/preference':
        return json({ timeZone: this.timeZone });
      case 'GET ticktick/project/inbox/data':
        return json({ tasks: this.tasks.filter(({ projectId, status }) => projectId === INBOX && status === 0) });
      case 'POST ticktick/task/undone': {
        const [from, to] = [parseDate(body.startDate), parseDate(body.endDate)];
        if (to - from >= 14 * 86_400_000) return json([]);
        return json(
          this.tasks.filter(
            ({ projectId, status, dueDate }) =>
              status === 0 &&
              isWithin(dueDate, from, to) &&
              (!body.projectIds || body.projectIds.includes(projectId) || (projectId === INBOX && body.projectIds.includes('inbox'))),
          ),
        );
      }
      case 'POST ticktick/task/completed':
        return json(
          this.tasks
            .filter(
              ({ status, completedTime }) =>
                status === 2 && isWithin(completedTime, parseDate(body.startDate), parseDate(body.endDate)),
            )
            .slice(0, LIST_LIMIT),
        );
      case 'POST ticktick/task/filter':
        return json(
          this.tasks
            .filter(
              ({ status, startDate }) =>
                body.status.includes(status) &&
                isWithin(startDate, parseDate(body.startDate), parseDate(body.endDate)),
            )
            .slice(0, LIST_LIMIT),
        );
    }

    const [, method, projectId, id, complete] =
      /^(\w+) ticktick\/project\/([^/]+)\/task\/([^/]+?)(\/complete)?$/.exec(route) ?? [];
    const task = this.tasks.find(
      (candidate) => candidate.id === id && (candidate.projectId === projectId || projectId === 'inbox'),
    );
    if (!task) return json({ errorCode: 'task_not_found' }, 404);
    if (method === 'GET') return json(task);
    if (complete) this.complete(task);
    else this.tasks.splice(this.tasks.indexOf(task), 1);
    return new Response(null, { status: 200 });
  };
}

function parseDate(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?[+-]\d{4}$/.test(value)) throw new Error(`Bad date ${value}`);
  return Date.parse(value.replace(/(\d{2})(\d{2})$/, '$1:$2'));
}

function formatDate(instant: number): string {
  return new Date(instant).toISOString().replace('Z', '+0000');
}

function isWithin(value: string | undefined, from: number, to: number): boolean {
  if (value === undefined) return false;
  const instant = parseDate(value);
  return instant >= from && instant <= to;
}
