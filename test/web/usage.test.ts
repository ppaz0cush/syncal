import { QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionInfo, IntegrationInfo } from '../../src/shared/api';
import type { UsageMetric, UsageReport } from '../../src/shared/usage';
import { queryClient, refreshConnections, usageQuery } from '../../src/web/api/queries';
import { formatAmount, formatLeft, formatLimit, formatShare } from '../../src/web/usage/format';
import { chooseApp, findUsageSource, groupByService, judgeUsage, tightestItem } from '../../src/web/usage/summary';

const metric = (changes: Partial<UsageMetric>): UsageMetric => ({
  id: 'd1.rows-read',
  service: 'D1',
  name: 'Rows read',
  unit: 'count',
  used: 10,
  problem: null,
  limit: 100,
  overLimit: 'blocks',
  resetsAt: null,
  slots: false,
  estimate: null,
  itemsLabel: null,
  items: [],
  itemLimit: null,
  ...changes,
});
const report = (metrics: UsageMetric[], changes: Partial<UsageReport> = {}): UsageReport => ({
  readAt: 0,
  accountName: 'Example',
  metrics,
  apps: null,
  unavailable: [],
  warnings: [],
  ...changes,
});

describe('formatting usage', () => {
  it('shows amounts in the unit of the limit', () => {
    expect([0, 999, 1_500, 999_700, 475_300_000, 5e9, 1e10].map((bytes) => formatAmount(bytes, 'bytes'))).toEqual([
      '0 B',
      '999 B',
      '1.5 kB',
      '1 MB',
      '475 MB',
      '5 GB',
      '10 GB',
    ]);
    expect(formatAmount(1_234_567, 'count')).toBe('1,234,567');
    expect(formatAmount(0.004, 'gb-month')).toBe('<0.01 GB-month');
    expect(formatAmount(12_999.6, 'gb-seconds')).toBe('13,000 GB-s');
  });

  it('shortens a limit only when that loses nothing', () => {
    expect([5_000_000, 100_000, 1_500_000, 1_234_567, 1_000].map((limit) => formatLimit(limit, 'count'))).toEqual([
      '5M',
      '100k',
      '1.5M',
      '1,234,567',
      '1,000',
    ]);
  });

  it('tells what is left and what is too much', () => {
    expect(formatLeft(3, { limit: 5, unit: 'count' })).toBe('2 left');
    expect(formatLeft(112, { limit: 100, unit: 'count' })).toBe('12 over');
  });

  it('never rounds a percentage to 0% or up to 100%', () => {
    expect([0, 0.000_01, 0.012_3, 0.29, 0.9996, 1, 1.234].map(formatShare)).toEqual([
      '0%',
      '<0.1%',
      '1.2%',
      '29%',
      '99%',
      '100%',
      '123%',
    ]);
  });
});

describe('the verdict', () => {
  it('is good only when every limit is known and fine', () => {
    expect(judgeUsage(report([metric({})]), false)).toMatchObject({ tone: 'ok', text: 'All good' });
    expect(judgeUsage(report([metric({}), metric({ used: null, problem: 'No access.' })]), false)).toMatchObject({
      tone: 'warn',
      text: '1 could not be read',
    });
    expect(judgeUsage(report([]), false).tone).toBe('warn');
  });

  it('counts what needs attention and what is unknown', () => {
    const metrics = [metric({ used: 75 }), metric({ used: 120 }), metric({ used: null, problem: 'No access.' })];
    expect(judgeUsage(report(metrics), false)).toMatchObject({
      tone: 'bad',
      text: '2 limits need attention, 1 could not be read',
    });
    expect(judgeUsage(report([metric({ used: 75 })]), false)).toMatchObject({
      tone: 'warn',
      text: '1 limit needs attention',
    });
    expect(judgeUsage(report([metric({ slots: true, used: 5, limit: 5 })]), false).tone).toBe('warn');
  });

  it('does not promise anything with old or incomplete numbers', () => {
    expect(judgeUsage(report([metric({})]), true)).toMatchObject({ tone: 'neutral', text: 'All good when last read' });
    expect(judgeUsage(report([metric({})], { warnings: ['Only the first 100 databases are included.'] }), false).tone).toBe(
      'neutral',
    );
  });
});

it('names the item that is closer to its own limit than the account is to the common one', () => {
  const items = [{ key: 'd1:a', name: 'main', used: 45 }];
  expect(tightestItem(metric({ used: 45, limit: 1_000, items, itemLimit: 50 }))?.name).toBe('main');
  expect(tightestItem(metric({ used: 45, limit: 50, items, itemLimit: 500 }))).toBeNull();
});

it('does not call a service unused when one of its numbers is unknown', () => {
  const groups = groupByService([
    metric({ service: 'KV', used: 0 }),
    metric({ service: 'R2', used: 0 }),
    metric({ service: 'D1', used: 1 }),
    metric({ service: 'R2', used: null, problem: 'No access.' }),
  ]);
  expect(groups.used.map(({ service }) => service)).toEqual(['R2', 'D1']);
  expect(groups.unused.map(({ service }) => service)).toEqual(['KV']);
});

it('opens the app from the address, or else the one closest to a limit', () => {
  const items = [
    { key: 'd1:a', name: 'a', used: 20 },
    { key: 'd1:b', name: 'b', used: 10 },
  ];
  const apps = [
    { key: 'small', name: 'Small', resources: ['d1:b'] },
    { key: 'large', name: 'Large', resources: ['d1:a'] },
  ];
  const withApps = report([metric({ used: 30, items })], { apps });
  expect(chooseApp(withApps, 'small')?.key).toBe('small');
  expect(chooseApp(withApps, null)?.key).toBe('large');
  expect(chooseApp(withApps, 'deleted')?.key).toBe('large');
});

describe('choosing the connection', () => {
  const integration = (id: string, hasUsage: boolean) => ({ id, hasUsage }) as IntegrationInfo;
  const connection = (id: string, of: string) => ({ id, integration: of }) as ConnectionInfo;
  const integrations = [integration('notes', false), integration('cloud', true)];

  it('takes the first one that can report usage', () => {
    const connections = [connection('1', 'notes'), connection('2', 'cloud'), connection('3', 'cloud')];
    expect(findUsageSource(integrations, connections)?.connection?.id).toBe('2');
  });

  it('offers to add one, unless no integration can', () => {
    expect(findUsageSource(integrations, [connection('1', 'notes')])).toEqual({
      integration: integrations[1],
      connection: null,
    });
    expect(findUsageSource([integration('notes', false)], [connection('1', 'notes')])).toBeNull();
  });
});

describe('reading the usage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it('reuses the numbers for a minute, but not after a connection has changed', async () => {
    const fetch = vi.fn(async () => Response.json(report([metric({})])));
    vi.stubGlobal('fetch', fetch);
    const visit = async () => {
      const leave = new QueryObserver(queryClient, usageQuery('1')).subscribe(() => {});
      await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
      leave();
    };
    await visit();
    await visit();
    expect(fetch).toHaveBeenCalledTimes(1);

    refreshConnections();
    await visit();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
