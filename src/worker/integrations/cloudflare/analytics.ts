import { z } from 'zod';
import { addDays, toLocalDate } from '../../../shared/time';
import type { CloudflareAccount, CloudflareClient } from './client';
import { attempt, failure, type Part } from './parts';
import type { BillingPeriod, Periods } from './periods';

/** Highest number of rows that Cloudflare returns. A result that long can be cut off. */
const MAX_ROWS = 10_000;
/** How far back to look for the latest value of something that is not measured every day. */
const RECENT_DAYS = 30;

const amount = z.number().nonnegative();
/** Empty for usage that belongs to no single resource. */
const id = z
  .string()
  .nullish()
  .transform((value) => value ?? '');
const date = z.iso.date();

type Since = 'today' | 'month' | 'recent' | 'r2-start' | 'r2-first-day';

/** The fields of a row are also the fields that the query asks for. */
function dataset<Row extends z.ZodObject>(node: string, since: Since, row: Row) {
  return { node, since, row };
}

const row = <Dimensions extends z.ZodRawShape, Values extends z.ZodRawShape>(dimensions: Dimensions, values: Values) =>
  z.object({ dimensions: z.object(dimensions), ...values });
const sum = <Fields extends z.ZodRawShape>(fields: Fields) => ({ sum: z.object(fields) });
const max = <Fields extends z.ZodRawShape>(fields: Fields) => ({ max: z.object(fields) });

const DATASETS = {
  workers: dataset('workersInvocationsAdaptive', 'today', row({ scriptName: id }, sum({ requests: amount }))),
  pages: dataset(
    'pagesFunctionsInvocationsAdaptiveGroups',
    'today',
    row({ scriptName: id }, sum({ requests: amount })),
  ),
  d1: dataset(
    'd1AnalyticsAdaptiveGroups',
    'today',
    row({ databaseId: id }, sum({ rowsRead: amount, rowsWritten: amount })),
  ),
  kvOperations: dataset(
    'kvOperationsAdaptiveGroups',
    'today',
    row({ namespaceId: id, actionType: z.string() }, sum({ requests: amount })),
  ),
  kvStorage: dataset('kvStorageAdaptiveGroups', 'recent', row({ namespaceId: id, date }, max({ byteCount: amount }))),
  durableObjects: dataset(
    'durableObjectsInvocationsAdaptiveGroups',
    'today',
    row({ namespaceId: id }, sum({ requests: amount })),
  ),
  durableObjectsActivity: dataset(
    'durableObjectsPeriodicGroups',
    'today',
    row(
      { namespaceId: id },
      sum({ duration: amount, rowsRead: amount, rowsWritten: amount, inboundWebsocketMsgCount: amount }),
    ),
  ),
  durableObjectsStorage: dataset(
    'durableObjectsSqlStorageGroups',
    'recent',
    row({ namespaceId: id, date }, max({ storedBytes: amount })),
  ),
  queues: dataset(
    'queueMessageOperationsAdaptiveGroups',
    'today',
    row({ queueId: id }, sum({ billableOperations: amount })),
  ),
  ai: dataset('aiInferenceAdaptiveGroups', 'today', row({ modelId: id }, sum({ totalNeurons: amount }))),
  workflows: dataset('workflowsAdaptiveGroups', 'today', row({ workflowName: id }, sum({ stepCount: amount }))),
  hyperdrive: dataset('hyperdriveQueriesAdaptiveGroups', 'today', row({ configId: id }, { count: amount })),
  browser: dataset(
    'browserRenderingBrowserTimeUsageAdaptiveGroups',
    'today',
    z.object(sum({ totalSessionDurationMs: amount })),
  ),
  vectorizeQueries: dataset(
    'vectorizeV2QueriesAdaptiveGroups',
    'month',
    row({ indexName: id }, sum({ queriedVectorDimensions: amount })),
  ),
  vectorizeStorage: dataset(
    'vectorizeV2StorageAdaptiveGroups',
    'recent',
    row({ indexName: id, date }, max({ storedVectorDimensions: amount })),
  ),
  builds: dataset('workersBuildsBuildMinutesAdaptiveGroups', 'month', z.object(sum({ buildMinutes: amount }))),
  r2Operations: dataset(
    'r2OperationsAdaptiveGroups',
    'r2-start',
    row({ bucketName: id, actionType: z.string(), storageClass: id }, sum({ requests: amount })),
  ),
  r2Storage: dataset(
    'r2StorageAdaptiveGroups',
    'r2-first-day',
    row({ bucketName: id, date, storageClass: id }, max({ payloadSize: amount, metadataSize: amount })),
  ),
};

export type DatasetName = keyof typeof DATASETS;
export type Row<Name extends DatasetName> = z.infer<(typeof DATASETS)[Name]['row']>;
export type Analytics<Name extends DatasetName = DatasetName> = { [Each in Name]: Part<Row<Each>[]> };

/** One request each, so that a dataset that fails takes only a few others with it. */
const DAILY_AND_MONTHLY = [
  ['workers', 'pages'],
  ['d1', 'kvOperations'],
  ['durableObjects', 'durableObjectsActivity'],
  ['queues', 'ai', 'workflows', 'hyperdrive', 'browser'],
  ['kvStorage', 'durableObjectsStorage'],
  ['vectorizeQueries', 'vectorizeStorage', 'builds'],
] as const satisfies DatasetName[][];
const R2 = ['r2Operations', 'r2Storage'] as const satisfies DatasetName[];

type R2Name = (typeof R2)[number];
/** Does not compile when a dataset is in none of the requests above. */
type OtherName = (typeof DAILY_AND_MONTHLY)[number][number];

export async function readAnalytics(
  client: CloudflareClient,
  account: CloudflareAccount,
  periods: Periods,
): Promise<Analytics<OtherName>> {
  const results = await Promise.all(
    DAILY_AND_MONTHLY.map((names) => readDatasets(client, account, names, (since) => filterFor(since, periods))),
  );
  return Object.assign({}, ...results) as Analytics<OtherName>;
}

export function readR2Analytics(
  client: CloudflareClient,
  account: CloudflareAccount,
  { start }: BillingPeriod,
): Promise<Analytics<R2Name>> {
  return readDatasets(client, account, R2, (since) =>
    since === 'r2-start'
      ? `datetime_geq: "${new Date(start).toISOString().slice(0, 19)}Z"`
      : `date_geq: "${toLocalDate(start, 'UTC')}"`,
  );
}

/** The smallest useful query, to check the permission. */
export async function checkAnalytics(client: CloudflareClient, account: CloudflareAccount, periods: Periods) {
  const { workers } = await readDatasets(client, account, ['workers'], (since) => filterFor(since, periods));
  return workers;
}

function filterFor(since: Since, { today, month }: Periods): string {
  const start = since === 'today' ? today : since === 'month' ? month : addDays(today, -RECENT_DAYS);
  return `date_geq: "${start}"`;
}

async function readDatasets<Name extends DatasetName>(
  client: CloudflareClient,
  account: CloudflareAccount,
  names: readonly Name[],
  filter: (since: Since) => string,
): Promise<Analytics<Name>> {
  const fields = names.map((name) => {
    const { node, since, row } = DATASETS[name];
    return `${name}: ${node}(limit: ${MAX_ROWS}, filter: { ${filter(since)} }) { ${selection(row)} }`;
  });
  const schema = z.object(Object.fromEntries(names.map((name) => [name, z.array(DATASETS[name].row)])));
  const result = await attempt('Account Analytics', () => client.query(account, fields.join(' '), schema));
  const parts = names.map((name) => [name, result.ok ? complete(result.data[name]!) : result]);
  return Object.fromEntries(parts) as Analytics<Name>;
}

function complete<Data>(rows: Data[]): Part<Data[]> {
  if (rows.length < MAX_ROWS) return { ok: true, data: rows };
  return failure('bad_response', 'Cloudflare returned too many rows to add all of them up.');
}

function selection(fields: z.ZodObject): string {
  return Object.entries(fields.shape)
    .map(([name, field]) => (field instanceof z.ZodObject ? `${name} { ${selection(field)} }` : name))
    .join(' ');
}
