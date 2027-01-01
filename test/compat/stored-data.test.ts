/**
 * Data written by earlier versions must keep working, and nothing that was transferred may be transferred again.
 * All expected values are literals on purpose: a test that used the app's own constants would change along with them.
 */
import { applyD1Migrations, createExecutionContext, createScheduledController, reset } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../src/worker/index';
import { automationRegistry, integrationRegistry, mcpServerRegistry } from '../../src/worker/platform/registry';
import { alarmOf, DAY, HOUR, request, runAlarm, signedIn, START } from '../helpers/app';
import { DATA_SOURCE_ID, NOTION_TOKEN, TICKTICK_TOKEN, type FakeServices } from '../integrations/fake-services';
import database0002 from './database-0002.sql?raw';
import database0003 from './database-0003.sql?raw';
import database0004 from './database-0004.sql?raw';
import exportV1 from './export-v1.json';
import { AUTOMATION, dumpDatabase, installServices, PASSWORD, populate, populateApps, useApp } from './populate';

const ID = 'notion-expiration-reminder';
const KEYS = {
  transferred: 'a0000000000040008000000000000001:2070-01-05',
  overridden: 'a0000000000040008000000000000002:2070-01-25',
  reset: 'a0000000000040008000000000000003:2070-01-06',
  answerLost: 'a0000000000040008000000000000004:2070-01-07',
  neverArrived: 'a0000000000040008000000000000005:2070-01-08',
  refused: 'a0000000000040008000000000000006:2070-01-04',
  added: 'a0000000000040008000000000000010:2070-01-01',
};
const OVERRIDES = [
  { pageId: 'a0000000000040008000000000000002', mode: 'days', days: 30 },
  { pageId: 'a0000000000040008000000000000007', mode: 'disabled' },
];

const WORKING_APP = {
  profile: expect.objectContaining({ open_id: 'ou_1', name: 'Test User' }),
  refreshed: 200,
};

/** What the scheduled run of the next day has to create, and which records it leaves unclear. */
interface Expected {
  created: string[];
  unclear: string[];
}

const FIXTURES: ({ name: string; sql: string; migrations: number; resetState: string } & Expected)[] = [
  {
    name: 'database-0002',
    sql: database0002,
    migrations: 2,
    resetState: 'done',
    created: ['Lease', 'New'],
    // This version did not store when the credentials were set, so the task could be in another account.
    unclear: [KEYS.neverArrived],
  },
  {
    name: 'database-0003',
    sql: database0003,
    migrations: 3,
    resetState: 'failed',
    created: ['Card', 'Lease', 'New', 'Passport'],
    unclear: [],
  },
  {
    name: 'database-0004',
    sql: database0004,
    migrations: 4,
    resetState: 'failed',
    created: ['Card', 'Lease', 'New', 'Passport'],
    unclear: [],
  },
];

let services: FakeServices;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  await reset();
  services = installServices();
});
afterEach(() => vi.unstubAllGlobals());

async function insert(sql: string): Promise<string> {
  const lines = sql.split('\n').filter((line) => line.startsWith('INSERT'));
  await env.DB.batch(lines.map((line) => env.DB.prepare(line)));
  return /^-- Session cookie: (.+)$/m.exec(sql)![1]!;
}

/** The task that an earlier version created without getting an answer, exactly as that version wrote it. */
function addLostTask(): void {
  services.ticktick.add({
    title: 'Visa — Expires 07/01/2070',
    content:
      'Original expiration date: 07/01/2070\nNotion: https://app.notion.com/p/a0000000000040008000000000000004',
    startDate: '2069-12-31T15:00:00.000+0000',
    dueDate: '2069-12-31T15:00:00.000+0000',
    timeZone: 'Asia/Tokyo',
  });
}

/** The hourly job arms the alarm, and the alarm runs whatever is due. */
async function runNextDay({ created, unclear }: Expected): Promise<void> {
  // Expired on the day of the first use, so it is only transferred if that date is still known.
  services.notion.add({ id: 'a0000000-0000-4000-8000-000000000010', title: 'New', expires: '2070-01-01' });
  const before = services.bodies('POST ticktick/task').length;
  vi.setSystemTime(START + DAY);
  await worker.scheduled(createScheduledController(), env, createExecutionContext());
  for (let runs = 0; runs < 5 && ((await alarmOf(ID)) ?? Infinity) <= Date.now(); runs++) await runAlarm(ID);

  const titles = services.bodies('POST ticktick/task').slice(before).map(({ title }) => title.split(' — ')[0]);
  expect(titles.sort()).toEqual(created);
  const { results } = await env.DB.prepare('SELECT key, state FROM effects ORDER BY key').all();
  const state = (key: string) => (unclear.includes(key) ? 'uncertain' : 'done');
  expect(results).toEqual(Object.values(KEYS).map((key) => ({ key, state: state(key) })));
}

async function expectUserData(cookie: string, resetState: string): Promise<void> {
  expect(await request('POST', '/auth/login', { body: { password: PASSWORD } })).toMatchObject({ status: 200 });
  const get = async (path: string) => (await request('GET', path, { cookie })).body;

  expect(await get('/settings')).toEqual({ timeZone: 'Asia/Tokyo', retentionDays: 120 });
  const { connections } = await get('/connections');
  expect(connections).toMatchObject([
    { integration: 'notion', name: 'My notion' },
    { integration: 'ticktick', name: 'My ticktick' },
  ]);
  for (const { id } of connections) {
    const test = await request('POST', `/connections/${id}/test`, { body: {}, cookie });
    expect(test.body.result.status).toBe('ok');
  }

  const config = {
    notionConnectionId: connections[0].id,
    tickTickConnectionId: connections[1].id,
    dataSource: { id: DATA_SOURCE_ID, name: 'Time Track' },
    expirationProperty: { id: 'ex;p', name: 'Expired' },
    statusProperty: { id: 'st@t', name: 'Status' },
    excludedStatuses: ['Done'],
    defaultLeadDays: 7,
    ignoreExpiredBefore: null,
  };
  const schedule = { kind: 'daily', time: '06:30' };
  expect(await get(AUTOMATION)).toMatchObject({ enabled: true, schedule, config, issues: [] });

  const { runs } = await get('/runs');
  expect(runs.map(({ status }: any) => status)).toEqual(['failed', 'failed', 'failed', 'success']);
  const { items } = await get(`/runs/${runs[3].id}`);
  expect(items.map(({ title }: any) => title)).toEqual(['Domain', 'Passport', 'Insurance']);

  const [exported] = (await get('/export')).automations;
  const baseline = { date: '2070-01-01', dataSourceId: DATA_SOURCE_ID, expirationPropertyId: 'ex;p' };
  expect(exported).toMatchObject({ id: ID, type: ID, schedule, config, data: { overrides: OVERRIDES, baseline } });
  expect(exported.effects.map(({ key, state }: any) => [key, state])).toEqual([
    [KEYS.transferred, 'done'],
    [KEYS.overridden, 'done'],
    ...(resetState === 'done' ? [[KEYS.reset, 'done']] : []),
    [KEYS.answerLost, 'uncertain'],
    [KEYS.neverArrived, 'uncertain'],
  ]);
}

it('finds stored data by ids that never change', () => {
  expect([...automationRegistry.keys()]).toEqual(expect.arrayContaining(['notion-expiration-reminder']));
  expect([...integrationRegistry.keys()]).toEqual(expect.arrayContaining(['notion', 'ticktick']));
  expect([...mcpServerRegistry.keys()]).toEqual(expect.arrayContaining(['lark']));
});

describe.each(FIXTURES)('$name', ({ sql, migrations, resetState, ...expected }) => {
  it.each([
    ['is upgraded', migrations],
    ['can also be written after the latest migrations, by an older version after a rollback', Infinity],
  ])('%s', async (_, migrationsBefore) => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, migrationsBefore));
    const cookie = await insert(sql);
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    addLostTask();
    await expectUserData(cookie, resetState);
    const app = /^-- App: (.+)$/m.exec(sql);
    if (app) expect(await useApp(JSON.parse(app[1]!))).toEqual(WORKING_APP);
    await runNextDay(expected);
  });
});

/** Also the source of new fixtures: `npm run test:record` prints what this version writes. */
it('handles the data of this version in the same way', async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const cookie = await populate(services);
  const app = await populateApps(services, cookie);
  if (import.meta.env.MODE === 'record') {
    const { body } = await request('GET', '/export', { cookie });
    console.log(`-- Session cookie: ${cookie}\n-- App: ${JSON.stringify(app)}\n${await dumpDatabase()}\n\n${JSON.stringify(body, null, 2)}`);
  }
  await expectUserData(cookie, 'failed');
  expect(await useApp(app)).toEqual(WORKING_APP);
  await runNextDay({ created: ['Card', 'Lease', 'New', 'Passport'], unclear: [] });
});

it('export-v1 can be imported into an empty installation', async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  vi.setSystemTime(START + HOUR);
  const call = await signedIn();
  const { status, body } = await call('POST', '/import', { file: exportV1, dryRun: false });
  expect({ status, warnings: body.warnings.length }).toEqual({ status: 200, warnings: 3 });
  expect((await call('GET', '/export')).body).toEqual({ ...exportV1, exportedAt: START + HOUR, connections: [] });

  const connect = async (integration: string, token: string) =>
    (await call('POST', '/connections', { integration, name: integration, credentials: { token } })).body.id;
  const config = {
    ...exportV1.automations[0]!.config,
    notionConnectionId: await connect('notion', NOTION_TOKEN),
    tickTickConnectionId: await connect('ticktick', TICKTICK_TOKEN),
  };
  await call('PUT', `${AUTOMATION}/config`, { config });
  expect((await call('POST', `${AUTOMATION}/enable`)).status).toBe(200);
  addLostTask();
  // Resets are not exported. The unclear attempt was made with a connection that does not exist here.
  await runNextDay({ created: ['Lease', 'New', 'Passport'], unclear: [KEYS.neverArrived] });
});
