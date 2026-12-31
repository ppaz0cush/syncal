import type { UsageMetric, UsageReport } from '../../../shared/usage';

/*
 * Every limit of Cloudflare's free plan that the report knows, checked on 2026-12-31. No API returns them, so compare
 * them with the linked pages whenever Cloudflare announces a change. A GB is read as 10^9 bytes, the cautious way.
 */

interface Limit
  extends
    Pick<UsageMetric, 'service' | 'name' | 'limit' | 'overLimit'>,
    Partial<Pick<UsageMetric, 'unit' | 'slots' | 'itemsLabel' | 'itemLimit' | 'estimate'>> {
  /** 'month' is the calendar month in UTC, 'billing' the billing period of R2. */
  resets: 'day' | 'month' | 'billing' | 'never';
}

const GB = 1e9;
const MB = 1e6;

const DAILY = { resets: 'day', overLimit: 'blocks' } as const;
const MONTHLY = { resets: 'month', overLimit: 'blocks' } as const;
const STORED = { resets: 'never', overLimit: 'blocks', unit: 'bytes' } as const;
const SLOTS = { resets: 'never', overLimit: 'blocks', slots: true } as const;
const BILLED = { resets: 'billing', overLimit: 'bills', itemsLabel: 'buckets' } as const;

const CALENDAR_MONTH = 'Cloudflare does not say on which day it starts again, so the calendar month in UTC is used.';
const LATEST_DAY = 'The latest value that Cloudflare measured, which can be a day old.';
const R2_STORAGE = 'Calculated from the highest amount of each day. The invoice can differ slightly.';
const R2_OPERATIONS = 'Counted by the analytics of Cloudflare. The invoice can differ slightly.';
const NOT_FREE = 'Infrequent Access has no free amount, and reading from it costs extra.';

const limits = <Id extends string>(table: Record<Id, Limit>): Record<Id, Limit> => table;

/** In the order of the report. The key is the id of the metric. */
export const LIMITS = limits({
  // https://developers.cloudflare.com/workers/platform/limits/
  'workers.requests': { ...DAILY, service: 'Workers', name: 'Requests', limit: 100_000, itemsLabel: 'apps' },
  'workers.scripts': { ...SLOTS, service: 'Workers', name: 'Workers', limit: 100 },
  'workers.cron-triggers': { ...SLOTS, service: 'Workers', name: 'Cron triggers', limit: 5, itemsLabel: 'Workers' },
  // https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/
  'workers.build-minutes': {
    ...MONTHLY,
    service: 'Workers',
    name: 'Build minutes',
    unit: 'minutes',
    limit: 3_000,
    estimate: CALENDAR_MONTH,
  },

  // https://developers.cloudflare.com/pages/platform/limits/
  'pages.builds': {
    ...MONTHLY,
    service: 'Pages',
    name: 'Builds',
    limit: 500,
    itemsLabel: 'projects',
    estimate: `Counts the deployments of the month, including direct uploads. ${CALENDAR_MONTH}`,
  },
  'pages.projects': { ...SLOTS, service: 'Pages', name: 'Projects', limit: 100 },

  // https://developers.cloudflare.com/d1/platform/pricing/ and https://developers.cloudflare.com/d1/platform/limits/
  'd1.rows-read': { ...DAILY, service: 'D1', name: 'Rows read', limit: 5_000_000, itemsLabel: 'databases' },
  'd1.rows-written': { ...DAILY, service: 'D1', name: 'Rows written', limit: 100_000, itemsLabel: 'databases' },
  'd1.storage': {
    ...STORED,
    service: 'D1',
    name: 'Storage',
    limit: 5 * GB,
    itemsLabel: 'databases',
    itemLimit: 500 * MB,
  },
  'd1.databases': { ...SLOTS, service: 'D1', name: 'Databases', limit: 10 },

  // https://developers.cloudflare.com/kv/platform/pricing/ and https://developers.cloudflare.com/kv/platform/limits/
  'kv.reads': { ...DAILY, service: 'KV', name: 'Reads', limit: 100_000, itemsLabel: 'namespaces' },
  'kv.writes': { ...DAILY, service: 'KV', name: 'Writes', limit: 1_000, itemsLabel: 'namespaces' },
  'kv.deletes': { ...DAILY, service: 'KV', name: 'Deletes', limit: 1_000, itemsLabel: 'namespaces' },
  'kv.lists': { ...DAILY, service: 'KV', name: 'Lists', limit: 1_000, itemsLabel: 'namespaces' },
  'kv.storage': {
    ...STORED,
    service: 'KV',
    name: 'Storage',
    limit: 1 * GB,
    itemsLabel: 'namespaces',
    estimate: LATEST_DAY,
  },
  'kv.namespaces': { ...SLOTS, service: 'KV', name: 'Namespaces', limit: 1_000 },

  // https://developers.cloudflare.com/durable-objects/platform/pricing/
  'durable-objects.requests': {
    ...DAILY,
    service: 'Durable Objects',
    name: 'Requests',
    limit: 100_000,
    itemsLabel: 'namespaces',
  },
  'durable-objects.duration': {
    ...DAILY,
    service: 'Durable Objects',
    name: 'Duration',
    unit: 'gb-seconds',
    limit: 13_000,
    itemsLabel: 'namespaces',
  },
  'durable-objects.rows-read': {
    ...DAILY,
    service: 'Durable Objects',
    name: 'Rows read',
    limit: 5_000_000,
    itemsLabel: 'namespaces',
  },
  'durable-objects.rows-written': {
    ...DAILY,
    service: 'Durable Objects',
    name: 'Rows written',
    limit: 100_000,
    itemsLabel: 'namespaces',
  },
  'durable-objects.storage': {
    ...STORED,
    service: 'Durable Objects',
    name: 'Storage',
    limit: 5 * GB,
    itemsLabel: 'namespaces',
    estimate: LATEST_DAY,
  },

  // https://developers.cloudflare.com/r2/pricing/ The free amounts cover Standard storage only.
  'r2.storage': {
    ...BILLED,
    service: 'R2',
    name: 'Storage',
    unit: 'gb-month',
    limit: 10,
    estimate: R2_STORAGE,
  },
  'r2.class-a': {
    ...BILLED,
    service: 'R2',
    name: 'Class A operations',
    limit: 1_000_000,
    estimate: R2_OPERATIONS,
  },
  'r2.class-b': {
    ...BILLED,
    service: 'R2',
    name: 'Class B operations',
    limit: 10_000_000,
    estimate: R2_OPERATIONS,
  },
  'r2.infrequent-storage': {
    ...BILLED,
    service: 'R2',
    name: 'Infrequent Access storage',
    unit: 'gb-month',
    limit: 0,
    estimate: `${R2_STORAGE} ${NOT_FREE}`,
  },
  'r2.infrequent-class-a': {
    ...BILLED,
    service: 'R2',
    name: 'Infrequent Access Class A operations',
    limit: 0,
    estimate: `${R2_OPERATIONS} ${NOT_FREE}`,
  },
  'r2.infrequent-class-b': {
    ...BILLED,
    service: 'R2',
    name: 'Infrequent Access Class B operations',
    limit: 0,
    estimate: `${R2_OPERATIONS} ${NOT_FREE}`,
  },

  // https://developers.cloudflare.com/queues/platform/pricing/ and
  // https://developers.cloudflare.com/queues/platform/limits/
  'queues.operations': { ...DAILY, service: 'Queues', name: 'Operations', limit: 10_000, itemsLabel: 'queues' },
  'queues.queues': { ...SLOTS, service: 'Queues', name: 'Queues', limit: 10_000 },

  // https://developers.cloudflare.com/workers-ai/platform/pricing/
  'workers-ai.neurons': { ...DAILY, service: 'Workers AI', name: 'Neurons', limit: 10_000, itemsLabel: 'models' },

  // https://developers.cloudflare.com/workflows/reference/pricing/
  'workflows.steps': { ...DAILY, service: 'Workflows', name: 'Steps', limit: 3_000, itemsLabel: 'workflows' },

  // https://developers.cloudflare.com/hyperdrive/platform/pricing/
  'hyperdrive.queries': {
    ...DAILY,
    service: 'Hyperdrive',
    name: 'Queries',
    limit: 100_000,
    itemsLabel: 'configurations',
  },

  // https://developers.cloudflare.com/vectorize/platform/pricing/
  'vectorize.queried': {
    ...MONTHLY,
    service: 'Vectorize',
    name: 'Queried dimensions',
    limit: 30_000_000,
    itemsLabel: 'indexes',
    estimate: `As on the price list, the stored dimensions of every queried index count too. ${CALENDAR_MONTH}`,
  },
  'vectorize.stored': {
    ...STORED,
    unit: 'count',
    service: 'Vectorize',
    name: 'Stored dimensions',
    limit: 5_000_000,
    itemsLabel: 'indexes',
    estimate: LATEST_DAY,
  },
  'vectorize.indexes': { ...SLOTS, service: 'Vectorize', name: 'Indexes', limit: 100 },

  // https://developers.cloudflare.com/browser-run/pricing/
  'browser-run.time': { ...DAILY, service: 'Browser Run', name: 'Browser time', unit: 'minutes', limit: 10 },
});

export type MetricId = keyof typeof LIMITS;

/** https://developers.cloudflare.com/workers/observability/logs/workers-logs/ */
export const UNAVAILABLE: UsageReport['unavailable'] = [
  {
    service: 'Workers Logs',
    name: 'Stored logs',
    limit: '0.5 GB per day',
    reason: 'Cloudflare has no official interface that reports how much of it is used.',
  },
];
