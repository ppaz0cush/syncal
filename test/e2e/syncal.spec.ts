/** One journey through the real app, from an empty database to daily use. The tests build on each other. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Locator, type Page, type Response } from '@playwright/test';

const MOCK = 'http://127.0.0.1:8899';
const REMINDER = '/automations/notion-expiration-reminder';
const PASSWORD = 'first-e2e-password';
const NEW_PASSWORD = 'second-e2e-password';
const TOKENS = ['notion-valid', 'ticktick-valid', 'notion-wrong', 'cloudflare-valid', 'cloudflare-limited', 'lark-app-secret', 'lark-access', 'lark-refresh'];
/** Entries of the mock server that expire within a week, and the one that gets a longer reminder below. */
const DUE = [
  'Cloud storage plan',
  'Exhibition membership',
  'Home insurance',
  'Laptop backup',
  'Long-term item 001',
  'Password manager',
  'Vehicle inspection',
  'Video conference pass',
  'Website domain',
];

interface MockState {
  today: string;
  entries: { id: string; name: string }[];
  tasks: { title: string; content: string; isAllDay: boolean; dueDate: string; projectId: string }[];
  notionWriteAttempts: number;
}

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
const problems: string[] = [];

test.beforeAll(async ({ browser }) => {
  await post('/__reset');
  context = await browser.newContext();
  page = await context.newPage();
  page.on('pageerror', (error) => problems.push(String(error)));
  page.on('console', (message) => {
    const expected = /status of 4\d\d/.test(message.text());
    if (['error', 'warning'].includes(message.type()) && !expected) problems.push(message.text());
  });
});
test.afterAll(() => context.close());

async function post(path: string, body: object = {}): Promise<void> {
  const response = await fetch(MOCK + path, { method: 'POST', body: JSON.stringify(body) });
  expect(response.ok).toBe(true);
}

const mock = async () => (await (await fetch(`${MOCK}/__state`)).json()) as MockState;
const dayMonthYear = (date: string) => date.split('-').reverse().join('/');
const inDays = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

async function changeEntry(name: string, change: object): Promise<void> {
  const { entries } = await mock();
  await post(`/__notion/entries/${entries.find((entry) => entry.name === name)!.id}`, change);
}

/** The names of the Notion entries that have a task. */
const transferred = async () => (await mock()).tasks.map(({ title }) => title.replace(/ — Expires .*/, '')).toSorted();

/** Moves unclear attempts into the past, because the app waits ten minutes before it checks them. */
function letUnclearAttemptsSettle(): void {
  const sql = "UPDATE effects SET claimed_at = claimed_at - 900000 WHERE state = 'uncertain'";
  const target = ['DB', '--local', '--persist-to', '.wrangler/e2e'];
  execFileSync('npx', ['wrangler', 'd1', 'execute', ...target, '--command', sql], { stdio: 'pipe' });
}

const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
const dialog = () => page.getByRole('dialog');

/** The table renders visible rows only, so the entry is searched first. */
async function findEntry(name: string): Promise<Locator> {
  await page.getByLabel('Search entries by name').fill(name);
  return page.getByRole('table', { name: 'Entries' }).getByRole('row').filter({ hasText: name });
}

async function closeDialog(): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(dialog()).toHaveCount(0);
}

async function signIn(password: string): Promise<void> {
  await page.getByLabel('Password', { exact: true }).fill(password);
  await button('Sign in').click();
}

/** Starts a run on the page of the reminder and waits for its result. */
async function run(summary: string, tasks: number): Promise<void> {
  await page.goto(REMINDER);
  const starting = page.waitForResponse((response) => response.url().endsWith(`${REMINDER}/run`));
  await button('Run now').click();
  if (tasks > 0) await dialog().getByRole('button', { name: `Create ${tasks} task` }).click();
  await finished(await starting, summary);
}

/** The page still shows the result of the run before, so the API tells when this one has ended. */
async function finished(started: Response, summary: string): Promise<void> {
  const { run } = await started.json();
  const result = async () => (await (await context.request.get(`/api/runs/${run.id}`)).json()).run.summary;
  await expect.poll(result, { timeout: 30_000 }).toBe(summary);
  await expect(page.getByRole('main').getByText(summary).first()).toBeVisible();
}

test('the first visit asks for the setup token and a password', async () => {
  await page.goto('/');
  await expect(page).toHaveTitle(/syncal/);
  await expect(page.getByRole('heading', { name: 'Set up syncal' })).toBeVisible();
  await page.getByLabel('Setup token').fill('wrong');
  await page.getByLabel('New password').fill(PASSWORD);
  await page.getByLabel('Repeat the password').fill(PASSWORD);
  await button('Set password and sign in').click();
  await expect(page.getByText('The setup token is not correct.')).toBeVisible();

  await page.getByLabel('Setup token').fill('e2e-setup-token');
  await button('Set password and sign in').click();
  await expect(page.getByRole('heading', { name: 'Automations' })).toBeVisible();
  await expect(page.getByText('Setup needed').first()).toBeVisible();

  const [cookie] = await context.cookies();
  expect(cookie).toMatchObject({ name: '__Host-syncal_session', httpOnly: true, secure: true, sameSite: 'Strict' });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Automations' })).toBeVisible();
});

test('the API is closed to visitors and to other sites', async ({ browser, baseURL }) => {
  const visitor = await browser.newContext();
  for (const path of ['automations', 'runs', 'connections', 'settings', 'export', 'auth/sessions']) {
    expect((await visitor.request.get(`${baseURL}/api/${path}`)).status(), path).toBe(401);
  }
  await visitor.close();
  const headers = { Origin: 'https://example.com' };
  expect((await context.request.post(`${baseURL}/api${REMINDER}/run`, { headers })).status()).toBe(403);
});

test('connections are tested, repaired and never show their token', async () => {
  await page.getByRole('link', { name: 'Integrations' }).first().click();
  await button('Add connection to Notion').click();
  await dialog().getByLabel('Name').fill('Workspace');
  await dialog().getByLabel('Internal integration secret').fill('notion-wrong');
  await dialog().getByRole('button', { name: 'Add connection' }).click();
  await expect(page.getByText('Credentials rejected').first()).toBeVisible();

  await button('Edit Workspace').click();
  await expect(dialog().getByLabel('Internal integration secret')).toHaveValue('');
  await dialog().getByLabel('Internal integration secret').fill('notion-valid');
  await dialog().getByRole('button', { name: 'Save' }).click();
  await expect(dialog()).toHaveCount(0);
  await expect(page.getByText('Credentials rejected')).toHaveCount(0);
  await expect(page.getByText('Working').first()).toBeVisible();

  await button('Add connection to TickTick').click();
  await dialog().getByLabel('Name').fill('Tasks');
  await dialog().getByLabel('API token').fill('ticktick-valid');
  await dialog().getByRole('button', { name: 'Add connection' }).click();
  await expect(dialog()).toHaveCount(0);

  const stored = await (await context.request.get('/api/connections')).text();
  for (const token of TOKENS) expect(stored + (await page.content())).not.toContain(token);
});

test('the TickTick diagnostic creates a task and removes it again', async () => {
  await button('Diagnostics for Tasks').click();
  await dialog().getByRole('button', { name: 'Run the check' }).click();
  await expect(dialog().getByRole('button', { name: 'Run again' })).toBeVisible();
  await expect(dialog().getByText('Failed: ')).toHaveCount(0);
  expect((await mock()).tasks).toEqual([]);
  await closeDialog();
});

test('the reminder is configured from the Notion schema', async () => {
  await page.goto(REMINDER);
  await expect(page.getByLabel('Data source')).toHaveValue(/Time Track/);
  await page.getByLabel('Expiration property').selectOption({ label: 'Expired (date)' });
  await page.getByLabel('Status property (optional)').selectOption({ label: 'Status (status)' });
  await page.getByLabel('Done').check();
  await page.getByLabel('Cancelled').check();
  await page.getByLabel('Default reminder').selectOption('7');
  await button('Save setup').click();
  await expect(button('Edit setup')).toBeVisible();
  await expect(await findEntry('Website domain')).toContainText('Due');
  await expect(await findEntry('Overdue service 1')).toContainText('Skipped');
});

test('completed entries are only loaded when they are asked for', async () => {
  const completed = page.getByRole('checkbox', { name: /^Show completed/ });
  const amount = page.getByRole('status').filter({ hasText: /entries$/ });
  await page.reload();
  await expect(amount).toHaveText('121 entries');
  await expect(completed).toHaveAccessibleName('Show completed');

  const actions = '**/actions/listEntries';
  await page.route(actions, (route) => route.fulfill({ status: 409, json: { error: { code: 'x', message: 'Refused' } } }));
  await completed.check();
  await expect(page.getByText('The completed entries could not be loaded')).toBeVisible();
  await expect(amount).toHaveText('121 entries');
  await page.unroute(actions);
  await button('Refresh entries').click();
  await expect(completed).toHaveAccessibleName('Show completed (9)');
  await expect(amount).toHaveText('130 entries');

  await page.getByLabel('Filter by transfer status').selectOption({ label: 'Excluded (9)' });
  await expect(amount).toHaveText('9 of 130 entries');
  await completed.uncheck();
  await expect(amount).toHaveText('121 entries');
});

test('individual reminders are saved without a save button', async () => {
  const longTerm = await findEntry('Long-term item 001');
  await expect(longTerm).toContainText('Pending');
  await longTerm.getByRole('combobox').selectOption('30');
  await expect(longTerm).toContainText('Due');
  const travelCard = await findEntry('Travel card');
  await travelCard.getByRole('combobox').selectOption('disabled');
  await expect(travelCard.locator('svg.text-ok')).toBeVisible();

  await page.reload();
  await findEntry('Travel card');
  await expect(travelCard.getByRole('combobox')).toHaveValue('disabled');
  await expect(travelCard).toContainText('Disabled');
});

test('the preview and enabling create nothing', async () => {
  await button('Preview next run').click();
  await expect(dialog()).toContainText(`The next run would create ${DUE.length} tasks`);
  for (const name of DUE) await expect(dialog()).toContainText(`${name} — Expires`);
  await closeDialog();

  await page.getByRole('switch').click();
  await expect(dialog()).toContainText(`The first run will create ${DUE.length} tasks`);
  await dialog().getByRole('button', { name: 'Enable', exact: true }).click();
  await expect(page.getByRole('switch')).toBeChecked();
  expect((await mock()).tasks).toEqual([]);
});

test('a run creates one task per due entry, even when an answer is lost', async () => {
  await post('/__behavior', { count: 1, drop: true });
  await run(`${DUE.length - 1} tasks created, 1 unclear`, DUE.length);

  const { today, tasks } = await mock();
  expect(await transferred()).toEqual(DUE);
  const task = tasks.find(({ title }) => title.startsWith('Home insurance'))!;
  const expires = dayMonthYear(inDays(today, 2));
  expect(task).toMatchObject({ title: `Home insurance — Expires ${expires}`, isAllDay: true });
  expect(task.content).toContain(expires);
  expect(task.content).toContain('https://app.notion.com/');
  // Midnight in Vietnam, written in UTC.
  expect(inDays(task.dueDate.slice(0, 10), 1)).toBe(today);
});

test('an unclear transfer is not repeated and settles by itself', async () => {
  await button(/^Resolve the transfer of /).click();
  await expect(dialog().getByRole('button', { name: 'Create it again' })).toBeDisabled();
  await expect(dialog().getByRole('button', { name: 'The task exists' })).toBeDisabled();
  await closeDialog();
  await run('1 unclear', 0);
  expect(await transferred()).toEqual(DUE);

  letUnclearAttemptsSettle();
  await run('1 task from an earlier run confirmed', 0);
  await run('Nothing to transfer', 0);
  expect(await transferred()).toEqual(DUE);
});

test('the user can settle an unclear transfer', async () => {
  const { today } = await mock();
  await changeEntry('Long-term item 050', { expires: today });
  await post('/__behavior', { count: 1, drop: true });
  await run('1 unclear', 1);

  letUnclearAttemptsSettle();
  await page.reload();
  await button('Resolve the transfer of Long-term item 050').click();
  await dialog().getByRole('button', { name: 'The task exists' }).click();
  await expect(await findEntry('Long-term item 050')).toContainText('Transferred');
  await run('Nothing to transfer', 0);
  expect(await transferred()).toHaveLength(DUE.length + 1);
});

test('only a new expiration date leads to another task', async () => {
  const { today } = await mock();
  await changeEntry('Website domain', { name: 'Website domain renamed' });
  await run('Nothing to transfer', 0);
  await changeEntry('Website domain renamed', { name: 'Website domain', expires: inDays(today, 4) });
  await run('1 task created', 1);
  const titles = (await mock()).tasks.map(({ title }) => title).filter((title) => title.startsWith('Website domain'));
  expect(titles).toEqual([
    `Website domain — Expires ${dayMonthYear(today)}`,
    `Website domain — Expires ${dayMonthYear(inDays(today, 4))}`,
  ]);
});

test('a reset entry is transferred again by the next run', async () => {
  const before = await transferred();
  await page.goto(REMINDER);
  const entry = await findEntry('Home insurance');
  await button('Reset the transfer of Home insurance').click();
  await expect(dialog()).toContainText('the next run creates a new task');
  await dialog().getByRole('button', { name: 'Reset' }).click();
  await expect(entry).toContainText('Due');
  await page.reload();
  await expect(await findEntry('Home insurance')).toContainText('Due');
  expect(await transferred()).toEqual(before);
  await run('1 task created', 1);
  expect(await transferred()).toEqual([...before, 'Home insurance'].toSorted());
});

test('a failed run is explained in the history and can be retried', async () => {
  const { today } = await mock();
  await changeEntry('Long-term item 060', { expires: today });
  await post('/__behavior', { count: 1, status: 400 });
  await run('1 failed', 1);

  await page.getByRole('link', { name: 'History' }).first().click();
  await page.getByLabel('Result').selectOption({ label: 'Failed' });
  await expect(page).toHaveURL(/status=failed/);
  await page.getByRole('row').filter({ hasText: '1 failed' }).getByRole('link').click();
  await expect(page.getByRole('region', { name: 'Items' })).toContainText('Long-term item 060');
  const retrying = page.waitForResponse((response) => response.url().endsWith('/retry'));
  await button('Retry 1 failed item').click();
  await finished(await retrying, '1 task created');
  expect(await transferred()).toContain('Long-term item 060');
});

test('the usage page shows what is close to a limit, what is unknown and which app used it', async () => {
  await page.goto('/usage');
  await page.getByRole('link', { name: 'Connect Cloudflare' }).click();
  await dialog().getByLabel('Name').fill('Account');
  await dialog().getByLabel('API token').fill('cloudflare-limited');
  await dialog().getByRole('button', { name: 'Add connection' }).click();
  await expect(page.getByText('D1 Read').first()).toBeVisible();

  const main = page.getByRole('main');
  await page.goto('/usage');
  await expect(main.getByText(/1 limit needs attention, 2 could not be read/)).toBeVisible();
  await expect(main.getByText('The token needs the permission "D1 Read"').first()).toBeVisible();

  await page.goto('/integrations');
  await button('Edit Account').click();
  await dialog().getByLabel('API token').fill('cloudflare-valid');
  await dialog().getByRole('button', { name: 'Save' }).click();
  await expect(dialog()).toHaveCount(0);
  await expect(page.getByText('Connected to Cloudflare.')).toBeVisible();

  await page.getByRole('link', { name: 'Usage', exact: true }).first().click();
  await expect(main.getByText('1 limit needs attention')).toBeVisible();
  await expect(main.getByText('could not be read')).toHaveCount(0);
  await expect(main.getByText('Almost used up').first()).toBeVisible();

  await main.getByRole('button', { name: /Rows written/ }).first().click();
  await expect(main.getByRole('row', { name: /orders 93,100/ })).toBeVisible();
  await main.getByRole('combobox', { name: 'App' }).selectOption('shop-site');
  await expect(main.getByText('shared with shop-api').first()).toBeVisible();
  await expect(page).toHaveURL(/app=/);

  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  const refreshed = page.waitForResponse((response) => response.url().endsWith('/usage'));
  await button('Refresh').click();
  const report = await (await refreshed).text();
  expect(requests).toHaveLength(1);
  for (const secret of [...TOKENS, 'plain text that must not be shown']) expect(report).not.toContain(secret);
});

/** A small AI app on another site. Its start page sends the user to syncal, and it keeps the answer. */
async function startApp(baseURL: string) {
  const answers: URLSearchParams[] = [];
  let start = '';
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://app');
    if (url.pathname === '/callback') answers.push(url.searchParams);
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(url.pathname === '/' ? `<a href="${start.replaceAll('&', '&amp;')}">Connect</a>` : '<h1>App</h1>');
  });
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const redirectUri = `${origin}/callback`;

  const post = (path: string, body: object, token?: string) =>
    fetch(baseURL + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  const { resource } = await (await fetch(`${baseURL}/.well-known/oauth-protected-resource/mcp/lark`)).json();
  const metadata = { client_name: 'Assistant', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' };
  const { client_id: clientId } = await (await post('/oauth/register', metadata)).json();
  const verifier = 'e2e-verifier-'.repeat(4);
  start = `${baseURL}/oauth/authorize?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'e2e-state',
    resource,
  })}`;
  const callTool = (token: string, name: string, args: object) => {
    const params = { name, arguments: args };
    return post('/mcp/lark', { jsonrpc: '2.0', id: 1, method: 'tools/call', params }, token);
  };
  return {
    origin,
    answers,
    callTool,
    exchange: async (code: string): Promise<string> => {
      const grant = { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier };
      return (await (await post('/oauth/token', grant)).json()).access_token;
    },
    stop: () => server.close(),
  };
}

test('Lark is connected by confirming twice', async () => {
  await page.getByRole('link', { name: 'Apps' }).first().click();
  await button('Connect Lark').click();
  await expect(page.getByText('Step 1 of 2')).toBeVisible();
  await expect(page.getByText('E2E-CODE')).toBeVisible();
  await post('/__lark/confirm');
  await expect(page.getByText('Step 2 of 2')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('user@example.test')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
});

test('the steps for an app contain the address of the server', async ({ baseURL }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByLabel('Which app do you want to connect?').selectOption('Codex');
  await expect(page.getByRole('list', { name: 'Steps for Codex' })).toContainText('Also allow changes');
  await button('Copy command').first().click();
  await expect(page.getByText('Command copied.')).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(`codex mcp add lark --url ${baseURL}/mcp/lark`);
});

test('missing permissions are asked for until the user has confirmed them', async () => {
  await page.goto('/apps?add_scopes=im:chat:readonly');
  await post('/__lark/confirm', { decline: true });
  await button('Reauthorize').click();
  await expect(page.getByText('was declined in Lark')).toBeVisible({ timeout: 15_000 });
  // What the browser does when the user comes back from the tab of Lark.
  await page.waitForTimeout(11_000);
  const refetched = page.waitForResponse((response) => response.url().endsWith('/lark/actions/state'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
  await refetched;
  await expect(page.getByText('was declined in Lark')).toBeVisible();
  await expect(page.getByText('im:chat:readonly')).toBeVisible();

  await post('/__lark/confirm');
  await button('Reauthorize').click();
  await expect(page.getByText('Step 2 of 2')).toBeVisible();
  await expect(button('Reauthorize')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('im:chat:readonly')).toHaveCount(0);
});

test('an app gets access when the user allows it, and loses it again', async ({ browser, baseURL }) => {
  const app = await startApp(baseURL!);
  try {
    // Coming from another site, the browser does not send the session at first. The user must not notice.
    await page.goto(app.origin);
    await page.getByRole('link', { name: 'Connect' }).click();
    await expect(page.getByRole('heading', { name: 'Allow Assistant to use Lark?' })).toBeVisible();
    await expect(page.getByText('This computer (127.0.0.1')).toBeVisible();
    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(violations.map(({ id }) => id)).toEqual([]);
    await button('Do not allow').click();
    await expect(page.getByRole('heading', { name: 'App' })).toBeVisible();
    expect(Object.fromEntries(app.answers[0]!)).toMatchObject({ error: 'access_denied', state: 'e2e-state', iss: baseURL });

    // In a browser without a session, the same address asks for the password first.
    const other = await browser.newContext();
    const visitor = await other.newPage();
    await visitor.goto(app.origin);
    await visitor.getByRole('link', { name: 'Connect' }).click();
    await visitor.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await visitor.getByRole('button', { name: 'Sign in' }).click();
    const allow = visitor.getByRole('button', { name: 'Allow', exact: true });
    await expect(allow).toBeDisabled();
    await visitor.getByLabel('Also allow changes').check();
    await allow.click();
    await expect(visitor.getByRole('heading', { name: 'App' })).toBeVisible();
    await other.close();

    const token = await app.exchange(app.answers[1]!.get('code')!);
    const found = await app.callTool(token, 'lark_api_search', { query: 'send message', include_docs: false });
    expect(await found.text()).toContain('im.v1.message.create');
    const described = await app.callTool(token, 'lark_api_describe', { name: 'im.v1.message.create' });
    expect(await described.text()).toContain('receive_id');
    expect(await (await app.callTool(token, 'lark_me', {})).text()).toContain('ou_e2e');

    await page.goto('/apps');
    await expect(page.getByText('Lark: read and change')).toBeVisible();
    await button('Disconnect Assistant').click();
    await expect(page.getByText('No apps yet')).toBeVisible();
    expect((await app.callTool(token, 'lark_me', {})).status).toBe(401);
  } finally {
    app.stop();
  }
});

test('an export contains no secret and can be imported again', async () => {
  await page.getByRole('link', { name: 'Settings' }).first().click();
  const downloading = page.waitForEvent('download');
  await button('Export data').click();
  const text = readFileSync(await (await downloading).path(), 'utf8');
  for (const secret of [...TOKENS, PASSWORD, 'scrypt', 'v1.']) expect(text).not.toContain(secret);

  const choose = (content: string) =>
    page.getByLabel('Export file').setInputFiles({
      name: 'export.json',
      mimeType: 'application/json',
      buffer: Buffer.from(content),
    });
  await choose(text);
  await expect(dialog()).toContainText('Everything in this file is already here');
  await closeDialog();

  const file = JSON.parse(text);
  file.settings.retentionDays = 30;
  await choose(JSON.stringify(file));
  await expect(dialog()).toContainText('Days to keep history: 90 → 30');
  await dialog().getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog()).toContainText('These changes have been saved.');
  await closeDialog();
  await expect(page.getByLabel('Keep the execution history for (days)')).toHaveValue('30');
});

test('changing the password signs out other browsers', async ({ browser, baseURL }) => {
  const other = await browser.newContext();
  const settings = `${baseURL}/api/settings`;
  await other.request.post(`${baseURL}/api/auth/login`, { data: { password: PASSWORD }, headers: { Origin: baseURL! } });
  expect((await other.request.get(settings)).status()).toBe(200);

  await page.getByLabel('Current password').fill(PASSWORD);
  await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
  await page.getByLabel('Repeat the new password').fill(NEW_PASSWORD);
  await button('Change password').click();
  await expect(page.getByText('Password changed. All other sessions are signed out and all apps are disconnected.')).toBeVisible();
  expect((await other.request.get(settings)).status()).toBe(401);
  await other.close();

  await button('Sign out').first().click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await signIn(PASSWORD);
  await expect(page.getByText('The password is not correct.')).toBeVisible();
  await signIn(NEW_PASSWORD);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toHaveCount(0);
});

for (const colorScheme of ['light', 'dark'] as const) {
  for (const [device, viewport] of Object.entries({
    desktop: { width: 1440, height: 900 },
    phone: { width: 360, height: 740 },
  })) {
    test(`pages are accessible and fit on a ${device} in ${colorScheme} mode`, async () => {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await page.setViewportSize(viewport);
      for (const path of ['/', REMINDER, '/history', '/integrations', '/apps', '/settings', '/usage']) {
        await page.goto(path);
        await page.waitForLoadState('networkidle');
        const { violations } = await new AxeBuilder({ page }).analyze();
        expect(violations.map(({ id, nodes }) => `${path} ${id}: ${nodes[0]?.target}`)).toEqual([]);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, path).toBeLessThanOrEqual(0);
      }
    });
  }
}

test('nothing was written to Notion and the browser reported no problem', async () => {
  expect((await mock()).notionWriteAttempts).toBe(0);
  expect(problems).toEqual([]);
});
