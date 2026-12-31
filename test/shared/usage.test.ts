import { describe, expect, it } from 'vitest';
import { metricLevel, reviewUsage, usageOfApp, type UsageMetric, type UsageReport } from '../../src/shared/usage';

const metric = (change: Partial<UsageMetric>): UsageMetric => ({
  id: 'db.rows',
  service: 'Database',
  name: 'Rows read',
  unit: 'count',
  used: 0,
  problem: null,
  limit: 100,
  overLimit: 'blocks',
  resetsAt: null,
  slots: false,
  estimate: null,
  itemsLabel: null,
  items: [],
  itemLimit: null,
  ...change,
});

const report = (change: Partial<UsageReport>): UsageReport => ({
  readAt: 0,
  accountName: 'Example',
  metrics: [],
  apps: [],
  unavailable: [],
  warnings: [],
  ...change,
});

describe('metricLevel', () => {
  it.each([
    [69, 'ok'],
    [70, 'warn'],
    [90, 'critical'],
    [100, 'over'],
  ])('rates %i of 100 as %s', (used, level) => {
    expect(metricLevel(metric({ used }))).toBe(level);
  });

  it('never rates an unread metric as fine', () => {
    expect(metricLevel(metric({ used: null, problem: 'No access' }))).toBe('unknown');
  });

  it('notices a single resource at its own limit', () => {
    const items = [{ key: 'db:1', name: 'one', used: 19 }];
    expect(metricLevel(metric({ used: 19, items, itemLimit: 20 }))).toBe('critical');
  });

  it('reports created things only when none is left', () => {
    expect(metricLevel(metric({ used: 99, slots: true }))).toBe('ok');
    expect(metricLevel(metric({ used: 100, slots: true }))).toBe('critical');
  });

  it('treats any usage without a free amount as over the limit', () => {
    expect(metricLevel(metric({ used: 0, limit: 0 }))).toBe('ok');
    expect(metricLevel(metric({ used: 1, limit: 0 }))).toBe('over');
  });
});

it('reviews the most urgent metric first and keeps unread ones apart', () => {
  const metrics = [
    metric({ id: 'fine', used: 5 }),
    metric({ id: 'high', used: 75 }),
    metric({ id: 'unread', used: null }),
    metric({ id: 'over', used: 120 }),
  ];
  const { attention, unknown } = reviewUsage(report({ metrics }));
  expect(attention.map(({ id }) => id)).toEqual(['over', 'high']);
  expect(unknown.map(({ id }) => id)).toEqual(['unread']);
});

it('adds up the resources of an app and names the apps that share them', () => {
  const items = [
    { key: 'db:1', name: 'one', used: 30 },
    { key: 'db:2', name: 'two', used: 12 },
    { key: 'db:3', name: 'three', used: 1 },
  ];
  const first = { key: 'app:first', name: 'first', resources: ['app:first', 'db:1', 'db:2'] };
  const second = { key: 'app:second', name: 'second', resources: ['app:second', 'db:2'] };
  const data = report({ metrics: [metric({ used: 43, items }), metric({ id: 'other', used: 9 })], apps: [first, second] });

  expect(usageOfApp(data, first)).toMatchObject([{ metric: { id: 'db.rows' }, used: 42, sharedWith: ['second'] }]);
  expect(usageOfApp(data, second)).toMatchObject([{ used: 12, sharedWith: ['first'] }]);
});
