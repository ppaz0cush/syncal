/**
 * Fills an empty database the way a user does: through the HTTP API and with real runs. It leaves one transfer in every
 * state that the ledger can hold. The fixtures in this folder were recorded with it; docs/testing.md explains how.
 */
import { env } from 'cloudflare:workers';
import { vi } from 'vitest';
import { cookieOf, MINUTE, request, runAlarm, START } from '../helpers/app';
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
