import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageMetric, UsageReport } from '../../src/shared/usage';
import { cloudflareIntegration } from '../../src/worker/integrations/cloudflare';
import type { IntegrationContext } from '../../src/worker/platform/definitions';
import { CallBudget } from '../../src/worker/platform/http';
import { CLOUDFLARE_TOKEN, FakeCloudflare, PLAIN_TEXT } from './fake-cloudflare';
import { failure, json } from './fake-services';

/** The next day in the time zone of the app, but not in UTC. */
const NOW = Date.parse('2070-01-15T20:00:00Z');
const DATABASE = 'd1d1d1d1-0000-4000-8000-000000000001';
/** Keys have no dashes. */
const DATABASE_KEY = 'd1:d1d1d1d1000040008000000000000001';
const NAMESPACE = 'a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0';
const OBJECTS = 'd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0';
const QUEUE = 'cececececececececececececececece';
const GONE = '1a2b3c4d5e6f1a2b3c4d5e6f1a2b3c4d';

let cloudflare: FakeCloudflare;
let ctx: IntegrationContext;
let rejected: string[];

beforeEach(() => {
  cloudflare = new FakeCloudflare();
  vi.stubGlobal('fetch', cloudflare.fetch);
  rejected = [];
  ctx = {
    env,
    budget: new CallBudget(),
    now: () => NOW,
    timeZone: 'Asia/Ho_Chi_Minh',
    onError: async ({ kind }) => void (kind === 'auth' && rejected.push(kind)),
  };
});
afterEach(() => vi.unstubAllGlobals());

const connect = (token = CLOUDFLARE_TOKEN) => cloudflareIntegration.createClient({ token }, ctx);
const readUsage = (token?: string) => cloudflareIntegration.usage!(connect(token), ctx);
const test = (token?: string) => cloudflareIntegration.test(connect(token), ctx);

function metric(report: UsageReport, id: string): UsageMetric {
  const found = report.metrics.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`The report has no ${id}`);
  return found;
}
const used = (report: UsageReport, id: string) => metric(report, id).used;
const unknownIds = ({ metrics }: UsageReport) => metrics.filter((entry) => entry.used === null).map(({ id }) => id);

const today = (dimensions: object, sum: object) => ({ at: '2070-01-15', dimensions, sum });

describe('the report', () => {
  it('recognises a resource whose id has dashes in only one of the answers', async () => {
    const dashed = NAMESPACE.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    cloudflare.addWorker('shop', { bindings: [{ type: 'kv_namespace', name: 'KV', namespace_id: NAMESPACE }] });
    cloudflare.lists['storage/kv/namespaces'] = [{ id: NAMESPACE, title: 'cache' }];
    cloudflare.usage = {
      kvOperationsAdaptiveGroups: [today({ namespaceId: NAMESPACE, actionType: 'read' }, { requests: 7 })],
      kvStorageAdaptiveGroups: [{ dimensions: { namespaceId: dashed, date: '2070-01-14' }, max: { byteCount: 900 } }],
    };

    const report = await readUsage();
    expect(metric(report, 'kv.storage')).toMatchObject({ used: 900, items: [{ name: 'cache', used: 900 }] });
    const { resources } = report.apps![0]!;
    for (const id of ['kv.reads', 'kv.storage']) expect(resources).toContain(metric(report, id).items[0]!.key);
  });

  it('adds up the account and breaks it down by resource', async () => {
    cloudflare.addWorker('shop', { crons: 2 });
    cloudflare.addWorker('blog', { crons: 1 });
    cloudflare.addProject('site', { production_script_name: 'pages-worker--1-production' });
    cloudflare.lists['d1/database'] = [{ uuid: DATABASE, name: 'orders', file_size: 460_000_000 }];
    cloudflare.lists['storage/kv/namespaces'] = [{ id: NAMESPACE, title: 'cache' }];
    cloudflare.lists['workers/durable_objects/namespaces'] = [{ id: OBJECTS, script: 'shop', class: 'Cart' }];
    cloudflare.usage = {
      workersInvocationsAdaptive: [
        today({ scriptName: 'shop' }, { requests: 100 }),
        today({ scriptName: 'blog' }, { requests: 300 }),
      ],
      pagesFunctionsInvocationsAdaptiveGroups: [
        today({ scriptName: 'pages-worker--1-production' }, { requests: 200 }),
      ],
      d1AnalyticsAdaptiveGroups: [
        today({ databaseId: DATABASE }, { rowsRead: 5000, rowsWritten: 40 }),
        today({ databaseId: GONE }, { rowsRead: 70, rowsWritten: 0 }),
      ],
      kvOperationsAdaptiveGroups: [
        today({ namespaceId: NAMESPACE, actionType: 'read' }, { requests: 7 }),
        today({ namespaceId: NAMESPACE, actionType: 'list' }, { requests: 3 }),
      ],
      kvStorageAdaptiveGroups: [
        { dimensions: { namespaceId: NAMESPACE, date: '2070-01-14' }, max: { byteCount: 900 } },
        { dimensions: { namespaceId: NAMESPACE, date: '2070-01-10' }, max: { byteCount: 5000 } },
        { dimensions: { namespaceId: GONE, date: '2070-01-14' }, max: { byteCount: 1 } },
      ],
      durableObjectsInvocationsAdaptiveGroups: [today({ namespaceId: OBJECTS }, { requests: 10 })],
      durableObjectsPeriodicGroups: [
        today({ namespaceId: OBJECTS }, { duration: 1.5, rowsRead: 8, rowsWritten: 9, inboundWebsocketMsgCount: 40 }),
      ],
      browserRenderingBrowserTimeUsageAdaptiveGroups: [today({}, { totalSessionDurationMs: 90_000 })],
      aiInferenceAdaptiveGroups: [today({ modelId: '@cf/example/model' }, { totalNeurons: 12.5 })],
    };

    const report = await readUsage();
    expect(report).toMatchObject({ readAt: NOW, accountName: 'Personal', warnings: [] });
    expect(metric(report, 'workers.requests')).toEqual({
      id: 'workers.requests',
      service: 'Workers',
      name: 'Requests',
      unit: 'count',
      used: 600,
      problem: null,
      limit: 100_000,
      overLimit: 'blocks',
      resetsAt: Date.parse('2070-01-16T00:00:00Z'),
      slots: false,
      estimate: null,
      itemsLabel: 'apps',
      items: [
        { key: 'worker:blog', name: 'blog', used: 300 },
        { key: 'pages:site', name: 'site', used: 200 },
        { key: 'worker:shop', name: 'shop', used: 100 },
      ],
      itemLimit: null,
    });
    expect(metric(report, 'd1.rows-read')).toMatchObject({
      used: 5070,
      items: [
        { key: DATABASE_KEY, name: 'orders', used: 5000 },
        { key: `d1:${GONE}`, name: 'Deleted database (1a2b3c4d)', used: 70 },
      ],
    });
    expect(metric(report, 'd1.storage')).toMatchObject({ used: 460_000_000, itemLimit: 500_000_000, resetsAt: null });
    expect(metric(report, 'kv.storage')).toMatchObject({ used: 900, items: [{ name: 'cache', used: 900 }] });
    expect(metric(report, 'durable-objects.requests')).toMatchObject({
      used: 12,
      items: [{ key: `do:${OBJECTS}`, name: 'Cart (shop)', used: 12 }],
    });
    expect(metric(report, 'workers.cron-triggers')).toMatchObject({ used: 3, limit: 5, slots: true });
    expect(metric(report, 'workers-ai.neurons').items).toEqual([
      { key: 'ai:@cf/example/model', name: '@cf/example/model', used: 12.5 },
    ]);
    expect(['kv.reads', 'kv.writes', 'kv.lists', 'browser-run.time', 'd1.databases'].map((id) => used(report, id))).toEqual(
      [7, 0, 3, 1.5, 1],
    );
    expect(unknownIds(report)).toEqual([]);
    expect(report.unavailable).toMatchObject([{ service: 'Workers Logs' }]);
  });

  it('counts days and months in UTC', async () => {
    const requests = (at: string, amount: number) => ({ at, dimensions: { scriptName: 'shop' }, sum: { requests: amount } });
    cloudflare.usage = {
      workersInvocationsAdaptive: [requests('2070-01-14T23:59:59Z', 1000), requests('2070-01-15T00:00:00Z', 5)],
      workersBuildsBuildMinutesAdaptiveGroups: [
        { at: '2069-12-31', sum: { buildMinutes: 1000 } },
        { at: '2070-01-01', sum: { buildMinutes: 4 } },
      ],
    };
    const deployedAt = (time: string, isSkipped = false) => ({ created_on: time, is_skipped: isSkipped });
    cloudflare.addProject('site', {}, [
      deployedAt('2070-01-15T08:00:00Z'),
      deployedAt('2070-01-02T08:00:00Z', true),
      deployedAt('2070-01-01T00:00:00Z'),
      deployedAt('2069-12-31T23:59:59Z'),
    ]);
    cloudflare.addProject('old', {}, [deployedAt('2069-12-31T23:59:59Z')]);

    const report = await readUsage();
    expect(used(report, 'workers.requests')).toBe(5);
    expect(metric(report, 'workers.build-minutes')).toMatchObject({
      used: 4,
      resetsAt: Date.parse('2070-02-01T00:00:00Z'),
      estimate: expect.stringContaining('calendar month in UTC'),
    });
    expect(metric(report, 'pages.builds')).toMatchObject({ used: 2, items: [{ key: 'pages:site', used: 2 }] });
    expect(cloudflare.count(/old\/deployments/)).toBe(0);
  });

  it('counts the stored vectors of every index that was queried', async () => {
    cloudflare.lists['vectorize/v2/indexes'] = [{ name: 'texts' }, { name: 'unused' }];
    const stored = (indexName: string, date: string, storedVectorDimensions: number) => ({
      dimensions: { indexName, date },
      max: { storedVectorDimensions },
    });
    cloudflare.usage = {
      vectorizeV2QueriesAdaptiveGroups: [
        { at: '2070-01-03', dimensions: { indexName: 'texts' }, sum: { queriedVectorDimensions: 500 } },
      ],
      vectorizeV2StorageAdaptiveGroups: [
        stored('texts', '2070-01-13', 1000),
        stored('texts', '2070-01-14', 2000),
        stored('unused', '2070-01-14', 9000),
      ],
    };
    const report = await readUsage();
    expect(used(report, 'vectorize.queried')).toBe(2500);
    expect(used(report, 'vectorize.stored')).toBe(11_000);
  });

  it('warns that a paid plan has other limits', async () => {
    cloudflare.lists.subscriptions = [{ rate_plan: { id: 'workers_paid' }, state: 'Paid' }];
    expect((await readUsage()).warnings).toEqual([expect.stringContaining('Workers Paid')]);
  });
});

describe('R2', () => {
  const GB = 1e9;
  const stored = (date: string, gigabytes: number, storageClass = 'Standard', bucketName = 'photos') => ({
    dimensions: { bucketName, date, storageClass },
    max: { payloadSize: gigabytes * GB - 1000, metadataSize: 1000 },
  });
  const operation = (actionType: string, requests: number, at = '2070-01-02', storageClass = 'Standard') => ({
    at,
    dimensions: { bucketName: actionType === 'ListBuckets' ? '' : 'photos', actionType, storageClass },
    sum: { requests },
  });
  const subscribe = (start: string, end: string) => {
    const subscription = { rate_plan: { id: 'r2_paid' }, state: 'Paid', price: 0 };
    cloudflare.lists.subscriptions = [{ ...subscription, current_period_start: start, current_period_end: end }];
  };

  it('is added up over the billing period', async () => {
    subscribe('2069-12-20T10:00:00Z', '2070-01-20T10:00:00Z');
    cloudflare.usage = {
      r2StorageAdaptiveGroups: [
        stored('2069-12-19', 900),
        stored('2069-12-20', 30),
        stored('2070-01-14', 60),
        stored('2070-01-14', 15, 'Standard', 'eu_backups'),
      ],
      r2OperationsAdaptiveGroups: [
        operation('PutObject', 1000, '2069-12-20T09:59:59Z'),
        operation('PutObject', 10, '2069-12-20T10:00:00Z'),
        operation('ListBuckets', 2),
        operation('NotInventedYet', 3),
        operation('GetObject', 20),
        operation('DeleteObject', 50),
      ],
    };
    const report = await readUsage();
    const storage = metric(report, 'r2.storage');
    expect(storage).toMatchObject({ limit: 10, overLimit: 'bills', resetsAt: Date.parse('2070-01-20T10:00:00Z') });
    expect(storage.used).toBeCloseTo(3.5, 6);
    expect(storage.items).toMatchObject([
      { key: 'r2:photos', used: expect.closeTo(3, 6) },
      { key: 'r2:eu_backups', used: expect.closeTo(0.5, 6) },
    ]);
    expect(storage.estimate).not.toContain('calendar month');
    expect(metric(report, 'r2.class-a')).toMatchObject({
      used: 15,
      items: [{ key: 'r2:photos', used: 13 }, { name: 'No bucket', used: 2 }],
    });
    expect(used(report, 'r2.class-b')).toBe(20);
    expect(report.metrics.map(({ id }) => id)).not.toContain('r2.infrequent-storage');
  });

  it('has no free amount for Infrequent Access', async () => {
    cloudflare.usage = {
      r2StorageAdaptiveGroups: [stored('2070-01-02', 30), stored('2070-01-02', 60, 'InfrequentAccess')],
      r2OperationsAdaptiveGroups: [operation('GetObject', 5, '2070-01-02', 'InfrequentAccess')],
    };
    const report = await readUsage();
    expect(used(report, 'r2.storage')).toBeCloseTo(1, 6);
    expect(metric(report, 'r2.infrequent-storage')).toMatchObject({ used: expect.closeTo(2, 6), limit: 0 });
    expect(metric(report, 'r2.infrequent-class-b')).toMatchObject({ used: 5, limit: 0 });
    expect(used(report, 'r2.class-b')).toBe(0);
    expect(report.metrics.map(({ id }) => id)).not.toContain('r2.infrequent-class-a');
  });

  it.each([
    ['there is no subscription', () => {}],
    ['the subscription has ended', () => subscribe('2069-11-20T00:00:00Z', '2069-12-20T00:00:00Z')],
    ['the token has no access to it', () => cloudflare.deny(/subscriptions/)],
  ])('uses the calendar month when %s', async (_reason, prepare) => {
    prepare();
    cloudflare.usage = { r2OperationsAdaptiveGroups: [operation('PutObject', 9, '2069-12-31'), operation('PutObject', 1)] };
    const report = await readUsage();
    expect(metric(report, 'r2.class-a')).toMatchObject({
      used: 1,
      resetsAt: Date.parse('2070-02-01T00:00:00Z'),
      estimate: expect.stringContaining('calendar month in UTC'),
    });
    expect(report.warnings).toEqual([]);
  });

  it('never reads the list of buckets, which could be billed', async () => {
    await readUsage();
    expect(cloudflare.count(/r2/)).toBe(0);
  });
});

describe('apps', () => {
  it('have everything that belongs to them and everything they use', async () => {
    cloudflare.lists['workers/durable_objects/namespaces'] = [{ id: OBJECTS, script: 'shop', class: 'Cart' }];
    cloudflare.lists.queues = [
      { queue_id: QUEUE, queue_name: 'mails', consumers: [{ script_name: 'mailer' }], producers: [] },
    ];
    cloudflare.lists.workflows = [{ name: 'checkout', script_name: 'shop' }];
    cloudflare.addWorker('shop', {
      bindings: [
        { type: 'd1', name: 'DB', database_id: DATABASE },
        { type: 'kv_namespace', name: 'KV', namespace_id: NAMESPACE },
        { type: 'r2_bucket', name: 'R2', bucket_name: 'photos', jurisdiction: 'eu' },
        { type: 'durable_object_namespace', name: 'CART', namespace_id: OBJECTS },
        { type: 'queue', name: 'MAILS', queue_name: 'mails' },
        { type: 'vectorize', name: 'INDEX', index_name: 'texts' },
        { type: 'hyperdrive', name: 'SQL', id: GONE },
        { type: 'not_invented_yet', name: 'NEW', id: 'x' },
      ],
    });
    cloudflare.addWorker('mailer');
    cloudflare.addProject('site', {
      deployment_configs: {
        production: {
          d1_databases: { DB: { id: DATABASE } },
          env_vars: { SECRET: { type: 'plain_text', value: PLAIN_TEXT } },
        },
        preview: { kv_namespaces: { KV: { namespace_id: NAMESPACE } }, r2_buckets: { R2: { name: 'photos' } } },
      },
    });
    const report = await readUsage();
    expect(report.apps).toEqual([
      {
        key: 'worker:shop',
        name: 'shop',
        resources: [
          'worker:shop',
          `do:${OBJECTS}`,
          'workflow:checkout',
          DATABASE_KEY,
          `kv:${NAMESPACE}`,
          'r2:eu_photos',
          `queue:${QUEUE}`,
          'vectorize:texts',
          `hyperdrive:${GONE}`,
        ],
      },
      { key: 'worker:mailer', name: 'mailer', resources: ['worker:mailer', `queue:${QUEUE}`] },
      { key: 'pages:site', name: 'site', resources: ['pages:site', DATABASE_KEY, `kv:${NAMESPACE}`, 'r2:photos'] },
    ]);
    expect(report.warnings).toEqual([]);
    expect(JSON.stringify(report)).not.toContain(PLAIN_TEXT);
  });

  it('are read with few requests, not too many at once', async () => {
    for (let i = 1; i <= 6; i++) cloudflare.addWorker(`worker-${i}`);
    await readUsage();
    expect(cloudflare.requests).toHaveLength(30);
    expect(cloudflare.mostAtOnce).toBeLessThanOrEqual(6);
  });

  it('are incomplete when there are too many Workers, and the report says so', async () => {
    for (let i = 1; i <= 40; i++) cloudflare.addWorker(`worker-${i}`, { crons: 1 });
    const report = await readUsage();
    expect(cloudflare.requests).toHaveLength(45);
    expect(cloudflare.count(/schedules/)).toBe(0);
    expect(unknownIds(report)).toEqual(['workers.cron-triggers']);
    expect(metric(report, 'workers.cron-triggers').problem).toContain('too many Workers');
    expect(used(report, 'workers.scripts')).toBe(40);
    expect(report.apps).toHaveLength(40);
    expect(report.warnings).toEqual([expect.stringContaining('Apps can be missing')]);
  });
});

describe('what cannot be read', () => {
  it('is unknown instead of 0 and names the missing permission', async () => {
    cloudflare.addWorker('shop', { bindings: [{ type: 'd1', database_id: DATABASE }] });
    cloudflare.usage.d1AnalyticsAdaptiveGroups = [today({ databaseId: DATABASE }, { rowsRead: 5, rowsWritten: 0 })];
    cloudflare.deny(/d1\/database/);
    const report = await readUsage();
    expect(unknownIds(report)).toEqual(['d1.storage', 'd1.databases']);
    expect(metric(report, 'd1.storage')).toMatchObject({ problem: expect.stringContaining('"D1 Read"'), items: [] });
    expect(metric(report, 'd1.rows-read').items).toEqual([{ key: DATABASE_KEY, name: 'Database d1d1d1d1', used: 5 }]);
    expect(report.warnings).toEqual([]);
  });

  it('takes only the numbers of the same request with it', async () => {
    cloudflare.answer(/kvOperations/, () => json({ data: null, errors: [{ message: 'upstream detail' }] }));
    const report = await readUsage();
    expect(unknownIds(report)).toEqual([
      'd1.rows-read',
      'd1.rows-written',
      'kv.reads',
      'kv.writes',
      'kv.deletes',
      'kv.lists',
    ]);
    expect(JSON.stringify(report)).not.toContain('upstream detail');
  });

  it('includes everything that depends on it', async () => {
    cloudflare.addWorker('shop');
    cloudflare.deny(/pages\/projects|workers\/scripts$/);
    const report = await readUsage();
    expect(unknownIds(report)).toEqual([
      'workers.scripts',
      'workers.cron-triggers',
      'pages.builds',
      'pages.projects',
    ]);
    expect(report.apps).toBeNull();
  });

  it('includes a result that may have been cut off', async () => {
    cloudflare.usage.workersInvocationsAdaptive = Array.from({ length: 10_000 }, (_, i) =>
      today({ scriptName: `worker-${i}` }, { requests: 1 }),
    );
    const { used: requests, problem } = metric(await readUsage(), 'workers.requests');
    expect(requests).toBeNull();
    expect(problem).toContain('too many rows');
  });

  it('includes a list that ends too early', async () => {
    const databases = Array.from({ length: 130 }, (_, i) => ({ uuid: `database-${i}`, name: `db-${i}`, file_size: 1 }));
    cloudflare.lists['d1/database'] = databases;
    expect(used(await readUsage(), 'd1.databases')).toBe(130);

    ctx.budget = new CallBudget();
    cloudflare.answer(/d1\/database/, () => json({ success: true, result: [], result_info: { total_count: 130 } }));
    expect(used(await readUsage(), 'd1.databases')).toBeNull();
  });

  it('is asked for again after a short interruption', async () => {
    let failures = 1;
    cloudflare.answer(/^GET queues/, () =>
      failures-- > 0 ? failure(503)() : json({ success: true, result: [], result_info: { total_count: 0 } }),
    );
    expect(unknownIds(await readUsage())).toEqual([]);
  });

  it('is an error when nothing is left to show', async () => {
    cloudflare.deny(/^(?!GET accounts)/);
    await expect(readUsage()).rejects.toMatchObject({ code: 'cloudflare_unavailable' });
    expect(rejected).toEqual([]);
  });
});

describe('the token', () => {
  it('is reported as rejected only when Cloudflare does not know it', async () => {
    await expect(readUsage('unknown')).rejects.toMatchObject({ kind: 'auth' });
    expect(rejected).toEqual(['auth']);
    expect(await test('unknown')).toMatchObject({ status: 'auth_error' });
  });

  it('may lack a permission that Cloudflare answers with 401', async () => {
    cloudflare.answer(/^GET hyperdrive/, () => json({ success: false, errors: [{ code: 10000, message: 'x' }] }, 401));
    expect(metric(await readUsage(), 'hyperdrive.queries').used).toBe(0);
    expect(rejected).toEqual([]);
    expect(await test()).toMatchObject({ status: 'permission_error' });
  });

  it('must belong to one account', async () => {
    cloudflare.accounts.push({ id: 'f'.repeat(32), name: 'Work' });
    await expect(readUsage()).rejects.toMatchObject({ message: expect.stringContaining('one account') });
    cloudflare.accounts = [];
    await expect(readUsage()).rejects.toMatchObject({ message: expect.stringContaining('Account Settings Read') });
  });

  it('is tested permission by permission', async () => {
    const { status, accountLabel, checks } = await test();
    expect({ status, accountLabel }).toEqual({ status: 'ok', accountLabel: 'Personal' });
    expect(checks).toHaveLength(11);

    cloudflare.deny(/subscriptions|vectorize\/v2/);
    const limited = await test();
    expect(limited).toMatchObject({ status: 'permission_error', accountLabel: 'Personal' });
    expect(limited.message).toContain('Billing Read, Vectorize Read');
    expect(limited.checks.filter(({ ok }) => !ok).map(({ label }) => label)).toEqual(['Billing Read', 'Vectorize Read']);
  });
});
