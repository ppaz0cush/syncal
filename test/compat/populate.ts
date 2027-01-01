/**
 * Fills an empty database the way a user does: through the HTTP API and with real runs. It leaves one transfer in every
 * state that the ledger can hold. The fixtures in this folder were recorded with it; docs/testing.md explains how.
 */
import { createHash } from 'node:crypto';
import { env } from 'cloudflare:workers';
import { vi } from 'vitest';
import { cookieOf, MINUTE, ORIGIN, request, runAlarm, START } from '../helpers/app';
import { appRequest, postForm, postJson, REDIRECT, VERIFIER } from '../helpers/mcp';
import { FakeLarkService } from '../integrations/fake-lark-service';
import {
  answerLost,
  DATA_SOURCE_ID,
  failure,
  FakeServices,
  NOTION_TOKEN,
  PROPERTY_IDS,
  TICKTICK_TOKEN,
  timeout,
} from '../integrations/fake-services';

export const PASSWORD = 'correct horse battery';
export const AUTOMATION = '/automations/notion-expiration-reminder';

/** Page ids as they are stored. Each name says what happened to the entry. */
const PAGES = {
  transferred: 'a0000000000040008000000000000001',
  overridden: 'a0000000000040008000000000000002',
  reset: 'a0000000000040008000000000000003',
  answerLost: 'a0000000000040008000000000000004',
  neverArrived: 'a0000000000040008000000000000005',
  refused: 'a0000000000040008000000000000006',
  disabled: 'a0000000000040008000000000000007',
  waiting: 'a0000000000040008000000000000008',
  finished: 'a0000000000040008000000000000009',
};

/** Fake Notion with the entries of the scenario, and an empty TickTick. */
export function installServices(): FakeServices {
  const services = new FakeServices(() => Date.now());
  const add = (id: string, title: string, expires: string, status = 'Active') =>
    services.notion.add({ id: id.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'), title, expires, status });
  add(PAGES.transferred, 'Domain', '2070-01-05');
  add(PAGES.overridden, 'Insurance', '2070-01-25');
  add(PAGES.reset, 'Passport', '2070-01-06');
  add(PAGES.answerLost, 'Visa', '2070-01-07');
  add(PAGES.neverArrived, 'Card', '2070-01-08');
  add(PAGES.refused, 'Lease', '2070-01-04');
  add(PAGES.disabled, 'Gym', '2070-01-03');
  add(PAGES.waiting, 'Licence', '2070-01-20');
  add(PAGES.finished, 'Warranty', '2070-01-04', 'Done');
  vi.stubGlobal('fetch', services.fetch);
  return services;
}

/** Returns the cookie of the session. Starts at START and leaves the automation enabled. */
export async function populate(services: FakeServices, { withReset = true } = {}): Promise<string> {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  const setup = await request('POST', '/auth/setup', { body: { setupToken: env.SETUP_TOKEN, password: PASSWORD } });
  const cookie = cookieOf(setup);
  const call = async (method: string, path: string, body?: unknown) => {
    const { status, body: answer } = await request(method, path, { body, cookie });
    if (status >= 400) throw new Error(`${method} ${path}: ${JSON.stringify(answer)}`);
    return answer;
  };
  const connect = async (integrationId: string, token: string): Promise<string> => {
    const body = { integration: integrationId, name: `My ${integrationId}`, credentials: { token } };
    return (await call('POST', '/connections', body)).id;
  };

  await call('PUT', '/settings', { timeZone: 'Asia/Tokyo', retentionDays: 120 });
  const config = {
    notionConnectionId: await connect('notion', NOTION_TOKEN),
    tickTickConnectionId: await connect('ticktick', TICKTICK_TOKEN),
    dataSource: { id: DATA_SOURCE_ID, name: 'Time Track' },
    expirationProperty: { id: PROPERTY_IDS.expiration, name: 'Expired' },
    statusProperty: { id: PROPERTY_IDS.status, name: 'Status' },
    excludedStatuses: ['Done'],
    defaultLeadDays: 7,
    ignoreExpiredBefore: null,
  };
  await call('PUT', `${AUTOMATION}/config`, { config });
  await call('PUT', `${AUTOMATION}/schedule`, { schedule: { kind: 'daily', time: '06:30' } });
  const setOverride = (pageId: string, override: object) =>
    call('POST', `${AUTOMATION}/actions/setOverride`, { pageId, override });
  await setOverride(PAGES.overridden, { mode: 'days', days: 30 });
  await setOverride(PAGES.disabled, { mode: 'disabled' });
  await call('POST', `${AUTOMATION}/enable`);

  const transfer = async (...pageIds: string[]) => {
    vi.setSystemTime(Date.now() + MINUTE);
    await call('POST', `${AUTOMATION}/run`, { input: { pageIds } });
    await runAlarm('notion-expiration-reminder');
  };
  await transfer(PAGES.transferred, PAGES.overridden, PAGES.reset);
  services.intercept('POST ticktick/task', answerLost, 1);
  await transfer(PAGES.answerLost);
  services.intercept('POST ticktick/task', timeout, 1);
  await transfer(PAGES.neverArrived);
  services.intercept('POST ticktick/task', failure(400), 1);
  await transfer(PAGES.refused);
  if (withReset) {
    await call('POST', `${AUTOMATION}/actions/resetTransfer`, { pageId: PAGES.reset, expiresOn: '2070-01-06' });
  }
  return cookie;
}

export interface PopulatedApp {
  clientId: string;
  accessToken: string;
  refreshToken: string;
}

/** Connects a Lark account, and an app that may use it. */
export async function populateApps(services: FakeServices, cookie: string): Promise<PopulatedApp> {
  const lark = new FakeLarkService(services.fetch);
  lark.confirmed = true;
  const call = async (path: string, body: object) => (await request('POST', `/mcp/${path}`, { body, cookie })).body;
  await call('servers/lark/actions/connect', { brand: 'lark' });
  for (let step = 0; step < 2; step++) {
    vi.setSystemTime(Date.now() + 5000);
    await call('servers/lark/actions/state', {});
  }

  const metadata = { client_name: 'Assistant', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' };
  const { body: app } = await postJson('/oauth/register', metadata);
  const answer = await call('authorize/decide', {
    request: {
      client_id: app.client_id,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
      code_challenge_method: 'S256',
      resource: `${ORIGIN}/mcp/lark`,
    },
    allow: true,
    allowWrite: true,
  });
  const { body: tokens } = await postForm('/oauth/token', {
    grant_type: 'authorization_code',
    client_id: app.client_id,
    code: new URL(answer.redirectTo).searchParams.get('code')!,
    code_verifier: VERIFIER,
  });
  return { clientId: app.client_id, accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

/** What the app and the Lark account have to be able to do after an update. */
export async function useApp(app: PopulatedApp): Promise<{ profile: unknown; refreshed: number }> {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lark_me', arguments: {} } };
  const headers = { Authorization: `Bearer ${app.accessToken}`, 'Content-Type': 'application/json' };
  const answer = await appRequest('/mcp/lark', { method: 'POST', headers, body: JSON.stringify(body) });
  const renewal = { grant_type: 'refresh_token', client_id: app.clientId, refresh_token: app.refreshToken };
  return {
    profile: answer.body?.result?.structuredContent,
    refreshed: (await postForm('/oauth/token', renewal)).status,
  };
}

/** All rows as INSERT statements, one per line. */
export async function dumpDatabase(): Promise<string> {
  const { results: tables } = await env.DB.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%migrations' AND name NOT LIKE 'sqlite%'
     AND name NOT LIKE '\\_cf%' ESCAPE '\\' ORDER BY rootpage`,
  ).all<{ name: string }>();
  const literal = (value: unknown) =>
    value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${String(value).replaceAll("'", "''")}'`;
  const lines: string[] = [];
  for (const { name } of tables) {
    const { results } = await env.DB.prepare(`SELECT * FROM ${name}`).all();
    for (const row of results) {
      lines.push(`INSERT INTO ${name} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(literal).join(', ')});`);
    }
  }
  return lines.join('\n');
}
