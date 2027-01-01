/**
 * Stand-in for Notion, TickTick, Cloudflare and Lark in browser tests and local development. All data is synthetic and kept
 * in memory.
 *
 *   PORT=8799 node test/e2e/mock-server.mjs
 *   NOTION_API_BASE=http://127.0.0.1:8799/notion
 *   TICKTICK_API_BASE=http://127.0.0.1:8799/ticktick
 *   CLOUDFLARE_API_BASE=http://127.0.0.1:8799/cloudflare
 *   LARK_API_BASE=http://127.0.0.1:8799/lark
 *
 * Tokens: notion-valid, notion-empty (nothing shared), ticktick-valid and ticktick-second (separate accounts),
 * cloudflare-valid and cloudflare-limited (without the permission "D1 Read").
 *
 * Control:
 *   POST /__reset                  Restores the initial data, dated relative to today, and clears the log.
 *   GET  /__state                  { today, entries, tasks, requests, notionWriteAttempts }
 *   POST /__behavior               { "count": 2, "status": 500 }  The next 2 task creations fail without creating.
 *                                  { "count": 1, "drop": true }   The next one creates, but the connection drops.
 *   POST /__lark/confirm           The user confirms whatever Lark asks for from now on, or declines with { "decline": true }.
 *   POST /__notion/entries/:id     { name?, expires?, status? }   expires: 'YYYY-MM-DD', { start, end } or null.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8799);
const DAY_MS = 86_400_000;
/** Asia/Ho_Chi_Minh has no daylight saving time. */
const TIME_ZONE = 'Asia/Ho_Chi_Minh';
const OFFSET_MS = 7 * 3_600_000;

const DATA_SOURCE_ID = uuid('data source');
const DATABASE_ID = uuid('database');
const STATUSES = ['Active', 'Done', 'Cancelled'];
const PRIORITIES = ['High', 'Medium', 'Low'];
const TAGS = ['Subscription', 'Insurance', 'Account', 'Backup', 'Maintenance'];
/** Notion sends property ids URL-encoded. */
const PROPERTIES = {
  Name: { id: 'title', type: 'title', title: {} },
  Expired: { id: 'xP%3Ad', type: 'date', date: {} },
  TimeLeft: { id: 'tL%40f', type: 'formula', formula: { expression: 'dateBetween(Expired, now(), "days")' } },
  Tags: { id: 'tAgs', type: 'multi_select', multi_select: { options: TAGS.map(option) } },
  Status: { id: 's%7Dta', type: 'status', status: { options: STATUSES.map(option), groups: [] } },
  Priority: { id: 'pRio', type: 'select', select: { options: PRIORITIES.map(option) } },
  Started: { id: 'sTrt', type: 'date', date: {} },
};

const INBOX_ID = 'inbox1001';
const LOOKUP_LIMIT = 200;
const UNDONE_RANGE_MS = 14 * DAY_MS;
const ACCOUNTS = ['ticktick-valid', 'ticktick-second'];

const CLOUDFLARE_ACCOUNT_ID = compact(uuid('cloudflare account'));

let state;
reset();

function reset() {
  state = {
    entries: createEntries(),
    tasks: [],
    lastTask: 0,
    requests: [],
    notionWriteAttempts: 0,
    behavior: { count: 0 },
    larkConfirmed: false,
    larkDeclined: false,
    larkTokens: 0,
  };
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://mock');
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString();

  let answer;
  try {
    const isForm = request.headers['content-type']?.startsWith('application/x-www-form-urlencoded');
    const body = isForm ? Object.fromEntries(new URLSearchParams(text)) : text === '' ? {} : JSON.parse(text);
    answer = handle({ method: request.method, url, body, headers: request.headers });
  } catch (error) {
    answer = { status: 400, body: { message: error.message } };
  }

  if (!url.pathname.startsWith('/__')) {
    const status = answer === 'drop' ? null : answer.status;
    state.requests.push({ method: request.method, path: url.pathname + url.search, status });
  }
  if (answer === 'drop') return request.socket.destroy();
  response.writeHead(answer.status, { 'Content-Type': 'application/json', ...answer.headers });
  response.end(answer.body === undefined ? undefined : JSON.stringify(answer.body));
});
server.listen(PORT, '127.0.0.1', () => console.log(`Mock Notion, TickTick, Cloudflare and Lark on http://127.0.0.1:${PORT}`));

function handle(request) {
  const { pathname } = request.url;
  if (pathname.startsWith('/__')) return control(request);
  if (pathname.startsWith('/notion/v1/')) return notion(request, pathname.slice('/notion/v1'.length));
  if (pathname.startsWith('/ticktick/open/v1/')) return tickTick(request, pathname.slice('/ticktick/open/v1'.length));
  if (pathname.startsWith('/cloudflare/client/v4/')) {
    return cloudflare(request, pathname.slice('/cloudflare/client/v4'.length));
  }
  const larkPath = /^\/lark\/lark\/(?:open|accounts)(\/.*)$/.exec(pathname)?.[1];
  if (larkPath) return lark(request, larkPath);
  if (pathname === '/lark/feishu/accounts/oauth/v1/app/registration') {
    if (request.body.action === 'begin') return ok({ device_code: 'device-1', user_code: 'E2E-CODE', interval: 1 });
    return ok(state.larkConfirmed ? { user_info: { tenant_brand: 'lark' } } : { error: 'authorization_pending' });
  }
  return { status: 404, body: { message: 'Unknown path' } };
}

/** Only the international service. A registration starts at Feishu, which sends the app there. */
function lark({ body }, path) {
  switch (path) {
    case '/oauth/v1/app/registration':
      if (!state.larkConfirmed) return ok({ error: 'authorization_pending' });
      return ok({ client_id: 'cli_e2e', client_secret: 'lark-app-secret', user_info: { tenant_brand: 'lark' } });
    case '/oauth/v1/device_authorization':
      return ok({ device_code: 'device-2', verification_uri_complete: 'https://accounts.example/confirm', interval: 1 });
    case '/oauth/v3/token':
      if (body.grant_type !== 'refresh_token' && state.larkDeclined) return ok({ error: 'access_denied' });
      if (body.grant_type !== 'refresh_token' && !state.larkConfirmed) return ok({ error: 'authorization_pending' });
      state.larkTokens++;
      return ok({
        access_token: `lark-access-${state.larkTokens}`,
        refresh_token: `lark-refresh-${state.larkTokens}`,
        expires_in: 7200,
      });
    case '/open-apis/authen/v1/user_info':
      return ok({ code: 0, data: { open_id: 'ou_e2e', name: 'Test User', email: 'user@example.test' } });
    default:
      return ok({ code: 0, data: {} });
  }
}

function ok(body) {
  return { status: 200, body };
}

function control({ method, url, body }) {
  const route = `${method} ${url.pathname}`;
  if (route === 'POST /__reset') {
    reset();
    return ok({});
  }
  if (route === 'POST /__lark/confirm') {
    state.larkConfirmed = true;
    state.larkDeclined = body.decline === true;
    return ok({});
  }
  if (route === 'GET /__state') {
    const { entries, tasks, requests, notionWriteAttempts } = state;
    return ok({ today: day(0), entries, tasks, requests, notionWriteAttempts });
  }
  if (route === 'POST /__behavior') {
    if (!Number.isInteger(body.count) || (!body.drop && !Number.isInteger(body.status))) {
      throw new Error('Expected { count, status } or { count, drop: true }');
    }
    state.behavior = body;
    return ok({});
  }
  const id = /^POST \/__notion\/entries\/([^/]+)$/.exec(route)?.[1];
  const entry = id && state.entries.find((candidate) => compact(candidate.id) === compact(id));
  if (!entry) return { status: 404, body: { message: 'Unknown path or entry' } };
  for (const field of ['name', 'expires', 'status']) if (field in body) entry[field] = body[field];
  return ok(entry);
}

// --- Notion ---------------------------------------------------------------------------------------

function notion({ method, url, body, headers }, path) {
  const readsWithPost = path === '/search' || /^\/data_sources\/[^/]+\/query$/.test(path);
  const writes = method !== 'GET' && !(method === 'POST' && readsWithPost);
  if (writes) state.notionWriteAttempts++;

  const token = bearer(headers);
  if (token !== 'notion-valid' && token !== 'notion-empty') {
    return notionError(401, 'unauthorized', 'API token is invalid.');
  }
  if (!headers['notion-version']) return notionError(400, 'missing_version', 'Notion-Version header is missing.');
  if (writes) return notionError(403, 'restricted_resource', 'Insufficient permissions for this endpoint.');

  if (path === '/users/me') {
    const name = token === 'notion-valid' ? 'Sample workspace' : 'Empty workspace';
    return ok({ object: 'user', id: uuid(token), type: 'bot', name: 'syncal', bot: { workspace_name: name } });
  }
  const shared = token === 'notion-valid';
  if (path === '/search') return ok(paginate(shared ? [dataSource()] : [], body));

  const [, id, query] = /^\/data_sources\/([^/]+)(\/query)?$/.exec(path) ?? [];
  if (!shared || !id || compact(id) !== compact(DATA_SOURCE_ID)) {
    return notionError(404, 'object_not_found', 'Could not find the object. Make sure it is shared.');
  }
  return query ? queryEntries(url.searchParams.getAll('filter_properties'), body) : ok(dataSource());
}

function notionError(status, code, message) {
  return { status, body: { object: 'error', status, code, message } };
}

function dataSource() {
  return {
    object: 'data_source',
    id: DATA_SOURCE_ID,
    parent: { type: 'database_id', database_id: DATABASE_ID },
    title: [richText('Time Track')],
    url: `https://app.notion.com/p/${compact(DATA_SOURCE_ID)}`,
    in_trash: false,
    properties: Object.fromEntries(Object.entries(PROPERTIES).map(([name, value]) => [name, { name, ...value }])),
  };
}

function queryEntries(selection, body) {
  let entries = [...state.entries];
  if (body.filter) {
    const matches = condition(body.filter);
    if (!matches) return notionError(400, 'validation_error', 'Unsupported filter.');
    entries = entries.filter(matches);
  }
  for (const { property, direction } of [...(body.sorts ?? [])].reverse()) {
    if (property === undefined) continue;
    const value = dateValue(property);
    if (!value) return notionError(400, 'validation_error', 'Unsupported sort.');
    const sign = direction === 'descending' ? -1 : 1;
    // Entries without a date come last, whatever the direction.
    entries.sort((a, b) => {
      const [x, y] = [value(a), value(b)];
      if (Number.isNaN(x) || Number.isNaN(y)) return Number(Number.isNaN(x)) - Number(Number.isNaN(y));
      return sign * (x - y);
    });
  }
  return ok(paginate(entries.map((entry) => page(entry, selection.map(decode))), body));
}

/** Null for a filter that is not supported here. */
function condition({ and, or, property, date, status }) {
  if (and || or) {
    const parts = (and ?? or).map(condition);
    if (parts.includes(null)) return null;
    return (entry) => (and ? parts.every((part) => part(entry)) : parts.some((part) => part(entry)));
  }
  if (property === 'Status' && status?.is_empty) return (entry) => !entry.status;
  if (property === 'Status' && STATUSES.includes(status?.does_not_equal)) {
    return (entry) => Boolean(entry.status) && entry.status !== status.does_not_equal;
  }
  const value = dateValue(property);
  const limit = Date.parse(date?.on_or_before);
  return value && !Number.isNaN(limit) ? (entry) => value(entry) <= limit : null;
}

/** Notion accepts the name or the id of a property. A date without a time counts as UTC. */
function dateValue(property) {
  const matches = (name) => property === name || decode(property ?? '') === decode(PROPERTIES[name].id);
  if (matches('Expired')) return ({ expires }) => Date.parse(expires?.start ?? expires);
  if (matches('Started')) return ({ started }) => Date.parse(started);
  return null;
}

function page(entry, selection) {
  const { expires } = entry;
  const left = expires && Math.floor((Date.parse(expires.start ?? expires) - Date.parse(day(0))) / DAY_MS);
  const date = (value) => value && { start: value.start ?? value, end: value.end ?? null, time_zone: null };
  const values = {
    Name: { title: entry.name ? [richText(entry.name)] : [] },
    Expired: { date: date(expires) },
    TimeLeft: { formula: { type: 'string', string: expires ? `${left} days` : null } },
    Tags: { multi_select: entry.tags.map(option) },
    Status: { status: entry.status && option(entry.status) },
    Priority: { select: option(entry.priority) },
    Started: { date: date(entry.started) },
  };
  const properties = {};
  for (const [name, { id, type }] of Object.entries(PROPERTIES)) {
    // Without a selection, this API version only returns the title.
    if (type === 'title' || selection.includes(decode(id))) properties[name] = { id, type, ...values[name] };
  }
  return {
    object: 'page',
    id: entry.id,
    parent: { type: 'data_source_id', data_source_id: DATA_SOURCE_ID },
    url: `https://app.notion.com/p/${compact(entry.id)}`,
    in_trash: false,
    properties,
  };
}

function paginate(items, { start_cursor: cursor, page_size: size = 100 }) {
  const start = Number(cursor ?? 0);
  const end = start + Math.min(size, 100);
  const more = end < items.length;
  return { object: 'list', results: items.slice(start, end), has_more: more, next_cursor: more ? String(end) : null };
}

function richText(text) {
  return { type: 'text', text: { content: text, link: null }, plain_text: text };
}

function option(name) {
  return { id: createHash('md5').update(name).digest('hex').slice(0, 4), name, color: 'default' };
}

function createEntries() {
  const entries = [];
  const add = (name, expires, status = 'Active') => {
    const index = entries.length;
    entries.push({
      id: uuid(`entry ${index}`),
      name,
      expires,
      status,
      tags: [TAGS[index % TAGS.length]],
      priority: PRIORITIES[index % PRIORITIES.length],
      started: day(-400 + index),
    });
  };

  add('Website domain', day(0));
  add('Cloud storage plan', day(0));
  add('Password manager', day(1));
  add('Home insurance', day(2));
  add('Laptop backup', day(3));
  add('Travel card', day(5));
  add('Vehicle inspection', day(7));
  add('Video conference pass', `${day(1)}T09:30:00.000+07:00`);
  add('Exhibition membership', { start: day(-3), end: day(1) });
  for (let i = 1; i <= 6; i++) add(`Overdue service ${i}`, day(-i * 5));
  for (let i = 1; i <= 5; i++) add(`Finished item ${i}`, day(i - 3), 'Done');
  for (let i = 1; i <= 4; i++) add(`Cancelled item ${i}`, day(i - 2), 'Cancelled');
  for (let i = 1; i <= 4; i++) add(`Idea without a date ${i}`, null);
  for (let i = 1; i <= 102; i++) add(`Long-term item ${String(i).padStart(3, '0')}`, day(8 + i * 6));
  return entries;
}

// --- TickTick -------------------------------------------------------------------------------------

function tickTick({ method, body, headers }, path) {
  const token = bearer(headers);
  if (!ACCOUNTS.includes(token)) {
    // The real service repeats the token as well.
    return { status: 401, body: { error: 'invalid_token', error_description: `Invalid access token: ${token}` } };
  }
  const account = token;
  const tasks = state.tasks.filter((task) => task.account === account);
  const within = (value, from, to) => {
    const instant = parseDate(value);
    return instant >= parseDate(from) && instant <= parseDate(to);
  };

  switch (`${method} ${path}`) {
    case 'POST /task':
      return createTask(account, body);
    case 'GET /project':
      return ok([{ id: 'project-errands', name: 'Errands', closed: false, kind: 'TASK' }]);
    case 'GET /project/inbox/data':
      return ok({ tasks: tasks.filter((task) => task.status === 0 && task.projectId === INBOX_ID).map(publicTask) });
    case 'POST /preference':
      return ok({ timeZone: TIME_ZONE });
    case 'POST /task/undone': {
      const { projectIds, startDate, endDate } = body;
      // The real service answers a range that is too long with nothing, not with an error.
      if (parseDate(endDate) - parseDate(startDate) >= UNDONE_RANGE_MS) return ok([]);
      const ids = projectIds?.map((id) => (id === 'inbox' ? INBOX_ID : id));
      const open = tasks.filter((task) => task.status === 0 && within(task.dueDate, startDate, endDate));
      return ok(open.filter((task) => !ids || ids.includes(task.projectId)).map(publicTask));
    }
    case 'POST /task/completed': {
      const done = tasks.filter((task) => task.status === 2 && within(task.completedTime, body.startDate, body.endDate));
      return ok(done.slice(0, LOOKUP_LIMIT).map(publicTask));
    }
    case 'POST /task/filter': {
      const { status = [0], startDate, endDate } = body;
      const found = tasks.filter((task) => status.includes(task.status) && within(task.startDate, startDate, endDate));
      return ok(found.slice(0, LOOKUP_LIMIT).map(publicTask));
    }
  }

  const [, projectId, id, complete] = /^\/project\/([^/]+)\/task\/([^/]+)(\/complete)?$/.exec(path) ?? [];
  const task = tasks.find((candidate) => candidate.id === id && [candidate.projectId, 'inbox'].includes(projectId));
  if (!task) return { status: 404, body: { errorCode: 'task_not_found' } };
  if (method === 'GET' && !complete) return ok(publicTask(task));
  if (method === 'DELETE' && !complete) {
    state.tasks = state.tasks.filter((other) => other !== task);
    return { status: 200 };
  }
  if (method === 'POST' && complete) {
    Object.assign(task, { status: 2, completedTime: formatDate(Date.now()) });
    return { status: 200 };
  }
  return { status: 405, body: { errorCode: 'method_not_allowed' } };
}

function createTask(account, body) {
  const { behavior } = state;
  const special = behavior.count > 0;
  if (special) behavior.count--;
  if (special && !behavior.drop) return { status: behavior.status, body: { errorCode: 'mock_failure' } };

  if (typeof body.title !== 'string' || body.title === '') {
    return { status: 400, body: { errorCode: 'title_missing' } };
  }
  const task = {
    account,
    id: `task-${++state.lastTask}`,
    projectId: body.projectId ?? INBOX_ID,
    title: body.title,
    content: body.content ?? '',
    isAllDay: body.isAllDay ?? false,
    startDate: body.startDate && formatDate(parseDate(body.startDate)),
    dueDate: body.dueDate && formatDate(parseDate(body.dueDate)),
    timeZone: body.timeZone ?? TIME_ZONE,
    priority: 0,
    status: 0,
  };
  state.tasks.push(task);
  return special ? 'drop' : ok(publicTask(task));
}

function publicTask(task) {
  return { ...task, account: undefined };
}

/** Accepts only the documented form, such as 2027-01-03T00:00:00+0700 or 2027-01-03T00:00:00.000+0000. */
function parseDate(value) {
  if (value === undefined) return NaN;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?[+-]\d{4}$/.test(value)) throw new Error(`Invalid date ${value}`);
  return Date.parse(value.replace(/(\d\d)(\d\d)$/, '$1:$2'));
}

function formatDate(instant) {
  return new Date(instant).toISOString().replace('Z', '+0000');
}

// --- Cloudflare -----------------------------------------------------------------------------------

function cloudflare({ method, url, body, headers }, path) {
  const token = bearer(headers);
  if (token !== 'cloudflare-valid' && token !== 'cloudflare-limited') {
    return cloudflareError(403, 9109, 'Invalid access token');
  }
  if (method === 'POST' && path === '/graphql') {
    return ok({ data: { viewer: { accounts: [cloudflareAnalytics(body.query)] } }, errors: null });
  }
  if (method !== 'GET') return cloudflareError(405, 10405, 'Method not allowed');
  if (path === '/accounts') {
    return ok({ success: true, result: [{ id: CLOUDFLARE_ACCOUNT_ID, name: 'Sample account' }] });
  }

  const { lists, scripts } = cloudflareAccount();
  const resource = path.replace(`/accounts/${CLOUDFLARE_ACCOUNT_ID}/`, '');
  if (resource === 'd1/database' && token === 'cloudflare-limited') {
    return cloudflareError(403, 10000, 'Authentication error');
  }
  const list = lists[resource];
  if (list) {
    const size = Number(url.searchParams.get('per_page') ?? 100);
    const start = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
    const result = list.slice(start, start + size);
    return ok({ success: true, result, result_info: { total_count: list.length, per_page: size } });
  }
  const [, script, part] = /^workers\/scripts\/([^/]+)\/(settings|schedules)$/.exec(resource) ?? [];
  if (scripts[script]) return ok({ success: true, result: scripts[script][part] });
  return cloudflareError(404, 7003, 'Could not route to the requested resource');
}

function cloudflareError(status, code, message) {
  return { status, body: { success: false, errors: [{ code, message }], messages: [], result: null } };
}

/** The Worker "shop-api" and the Pages project "shop-site" share the database "orders". */
function cloudflareAccount() {
  const orders = uuid('orders');
  const cache = compact(uuid('cache'));
  const deployment = (offset) => ({ created_on: `${utcDay(offset)}T00:00:00Z`, is_skipped: false });
  return {
    lists: {
      'workers/scripts': [{ id: 'shop-api' }],
      'workers/durable_objects/namespaces': [{ id: compact(uuid('cart')), script: 'shop-api', class: 'Cart' }],
      workflows: [],
      'pages/projects': [
        {
          name: 'shop-site',
          production_script_name: 'pages-worker--1001-production',
          preview_script_name: 'pages-worker--1001-preview',
          latest_deployment: deployment(0),
          deployment_configs: { production: { d1_databases: { DB: { id: orders } } }, preview: {} },
        },
      ],
      'pages/projects/shop-site/deployments': [deployment(0), deployment(-40)],
      'd1/database': [
        { uuid: orders, name: 'orders', file_size: 210_000_000 },
        { uuid: uuid('archive'), name: 'archive', file_size: 90_000_000 },
      ],
      'storage/kv/namespaces': [{ id: cache, title: 'cache' }],
      queues: [],
      'vectorize/v2/indexes': [],
      'hyperdrive/configs': [],
      subscriptions: [
        {
          rate_plan: { id: 'r2_paid' },
          state: 'Paid',
          current_period_start: `${utcDay(-10)}T00:00:00Z`,
          current_period_end: `${utcDay(20)}T00:00:00Z`,
        },
      ],
    },
    scripts: {
      'shop-api': {
        schedules: { schedules: [{ cron: '*/15 * * * *' }, { cron: '0 3 * * *' }] },
        settings: {
          bindings: [
            { type: 'd1', name: 'DB', database_id: orders },
            { type: 'kv_namespace', name: 'CACHE', namespace_id: cache },
            { type: 'r2_bucket', name: 'IMAGES', bucket_name: 'images' },
            { type: 'plain_text', name: 'GREETING', text: 'plain text that must not be shown' },
          ],
        },
      },
    },
  };
}

/** Only the rows written are close to their limit: 93,500 of 100,000. */
function cloudflareAnalytics(query) {
  const namespaceId = compact(uuid('cache'));
  const objects = { namespaceId: compact(uuid('cart')) };
  const image = { bucketName: 'images', storageClass: 'Standard' };
  const days = Array.from({ length: 11 }, (_, index) => utcDay(index - 10));
  const rows = {
    workersInvocationsAdaptive: [{ dimensions: { scriptName: 'shop-api' }, sum: { requests: 21_400 } }],
    pagesFunctionsInvocationsAdaptiveGroups: [
      { dimensions: { scriptName: 'pages-worker--1001-production' }, sum: { requests: 6_300 } },
    ],
    d1AnalyticsAdaptiveGroups: [
      { dimensions: { databaseId: uuid('orders') }, sum: { rowsRead: 1_250_000, rowsWritten: 93_100 } },
      { dimensions: { databaseId: uuid('archive') }, sum: { rowsRead: 4_000, rowsWritten: 400 } },
    ],
    kvOperationsAdaptiveGroups: [
      { dimensions: { namespaceId, actionType: 'read' }, sum: { requests: 18_000 } },
      { dimensions: { namespaceId, actionType: 'write' }, sum: { requests: 120 } },
    ],
    kvStorageAdaptiveGroups: [{ dimensions: { namespaceId, date: utcDay(-1) }, max: { byteCount: 3_200_000 } }],
    durableObjectsInvocationsAdaptiveGroups: [{ dimensions: objects, sum: { requests: 2_100 } }],
    durableObjectsPeriodicGroups: [
      {
        dimensions: objects,
        sum: { duration: 310.5, rowsRead: 9_000, rowsWritten: 1_100, inboundWebsocketMsgCount: 0 },
      },
    ],
    durableObjectsSqlStorageGroups: [{ dimensions: { ...objects, date: utcDay(-1) }, max: { storedBytes: 1_500_000 } }],
    r2OperationsAdaptiveGroups: [
      { dimensions: { ...image, actionType: 'PutObject' }, sum: { requests: 1_900 } },
      { dimensions: { ...image, actionType: 'GetObject' }, sum: { requests: 48_000 } },
    ],
    r2StorageAdaptiveGroups: days.map((date) => ({
      dimensions: { ...image, date },
      max: { payloadSize: 6_000_000_000, metadataSize: 1_000_000 },
    })),
  };
  const datasets = query.matchAll(/(\w+): (\w+)\(limit: \d+, filter:/g);
  return Object.fromEntries([...datasets].map(([, alias, dataset]) => [alias, rows[dataset] ?? []]));
}

// --- Helpers --------------------------------------------------------------------------------------

/** The date this many days from today in the app's time zone. */
function day(offset) {
  return new Date(Date.now() + OFFSET_MS + offset * DAY_MS).toISOString().slice(0, 10);
}

/** The same in UTC, which is how Cloudflare counts. */
function utcDay(offset) {
  return new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);
}

/** The same id for the same name, so that ids survive a restart. */
function uuid(name) {
  const hex = createHash('md5').update(name).digest('hex');
  return hex.replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5');
}

function compact(id) {
  return id.replaceAll('-', '').toLowerCase();
}

function decode(id) {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

function bearer(headers) {
  return headers.authorization?.replace(/^Bearer /, '');
}
