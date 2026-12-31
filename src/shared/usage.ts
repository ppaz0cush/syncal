/**
 * Usage of an account compared with its free limits, as reported by an integration. Nothing of it is stored.
 */

export interface UsageItem {
  /** Resource key such as 'd1:<id>'. The same resource has the same key in every metric and in `UsageApp`. */
  key: string;
  name: string;
  used: number;
}

export interface UsageMetric {
  /** Stable within a report, for example 'd1.rows-read'. */
  id: string;
  service: string;
  name: string;
  unit: 'count' | 'bytes' | 'gb-month' | 'gb-seconds' | 'minutes';
  /** Null when it could not be read; `problem` then says why. Never 0 instead of unknown. */
  used: number | null;
  problem: string | null;
  limit: number;
  /** What happens above the limit: requests fail, or the account is charged. */
  overLimit: 'blocks' | 'bills';
  /** When the usage starts again at 0. Null when it never does, such as for storage. */
  resetsAt: number | null;
  /** Things the user creates one by one, such as databases. They need attention only when none is left. */
  slots: boolean;
  /** Why the number may differ from what the service counts. Null when it is measured directly. */
  estimate: string | null;
  /** What `items` are, in the plural, for example 'databases'. Null without a breakdown. */
  itemsLabel: string | null;
  /** Largest first. Resources without usage can be missing. */
  items: UsageItem[];
  /** Limit of every single item, in addition to `limit`. */
  itemLimit: number | null;
}

export interface UsageApp {
  key: string;
  name: string;
  /** Keys of the items that belong to this app, including its own. */
  resources: string[];
}

export interface UsageReport {
  /** When the numbers were read. */
  readAt: number;
  accountName: string;
  metrics: UsageMetric[];
  /** Null when the service could not tell which resources belong together. */
  apps: UsageApp[] | null;
  /** Limits that exist but whose usage the service does not report. */
  unavailable: { service: string; name: string; limit: string; reason: string }[];
  /** What the user has to know to read the report correctly, such as an incomplete part of it. */
  warnings: string[];
}

export type UsageLevel = 'ok' | 'warn' | 'critical' | 'over' | 'unknown';

export const WARN_AT = 0.7;
export const CRITICAL_AT = 0.9;

/** Share of the limit, 1 at the limit. A limit of 0 is exceeded by any usage. */
export function usageShare(used: number, limit: number): number {
  if (limit > 0) return used / limit;
  return used > 0 ? Infinity : 0;
}

/** Highest share of the metric itself or of one of its items with an own limit. Null when unknown. */
export function metricShare(metric: UsageMetric): number | null {
  if (metric.used === null) return null;
  const { itemLimit } = metric;
  const shares = itemLimit === null ? [] : metric.items.map((item) => usageShare(item.used, itemLimit));
  return Math.max(usageShare(metric.used, metric.limit), ...shares);
}

export function metricLevel(metric: UsageMetric): UsageLevel {
  const share = metricShare(metric);
  if (share === null) return 'unknown';
  if (metric.slots) return share >= 1 ? 'critical' : 'ok';
  if (share >= 1) return 'over';
  if (share >= CRITICAL_AT) return 'critical';
  return share >= WARN_AT ? 'warn' : 'ok';
}

/** Metrics that need attention, highest share first, and those that could not be read. */
export function reviewUsage(report: UsageReport): { attention: UsageMetric[]; unknown: UsageMetric[] } {
  const share = (metric: UsageMetric) => metricShare(metric) ?? 0;
  return {
    attention: report.metrics
      .filter((metric) => !['ok', 'unknown'].includes(metricLevel(metric)))
      .toSorted((a, b) => share(b) - share(a) || 0),
    unknown: report.metrics.filter((metric) => metricLevel(metric) === 'unknown'),
  };
}

export interface AppUsage {
  metric: UsageMetric;
  used: number;
  /** Other apps that use the same resources. Their part of `used` is not known. */
  sharedWith: string[];
}

/** What the resources of one app used, for every metric that is broken down by resource. Highest share first. */
export function usageOfApp(report: UsageReport, app: UsageApp): AppUsage[] {
  const resources = new Set(app.resources);
  return report.metrics
    .flatMap((metric): AppUsage[] => {
      const items = metric.items.filter((item) => resources.has(item.key));
      if (metric.used === null || items.length === 0) return [];
      const others = (report.apps ?? []).filter(
        (other) => other.key !== app.key && items.some((item) => other.resources.includes(item.key)),
      );
      return [
        {
          metric,
          used: items.reduce((sum, item) => sum + item.used, 0),
          sharedWith: others.map(({ name }) => name),
        },
      ];
    })
    .toSorted((a, b) => usageShare(b.used, b.metric.limit) - usageShare(a.used, a.metric.limit) || 0);
}
