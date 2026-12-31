import type { ConnectionInfo, IntegrationInfo } from '../../shared/api';
import {
  metricLevel,
  metricShare,
  reviewUsage,
  usageOfApp,
  usageShare,
  type UsageApp,
  type UsageItem,
  type UsageMetric,
  type UsageReport,
} from '../../shared/usage';
import { plural } from '../lib/format';

/** Where the page gets its data. `connection` is null when it still has to be added. */
export interface UsageSource {
  integration: IntegrationInfo;
  connection: ConnectionInfo | null;
}

/** The first connection that can report usage. Null when no integration can. */
export function findUsageSource(integrations: IntegrationInfo[], connections: ConnectionInfo[]): UsageSource | null {
  const capable = integrations.filter(({ hasUsage }) => hasUsage);
  for (const connection of connections) {
    const integration = capable.find(({ id }) => id === connection.integration);
    if (integration) return { integration, connection };
  }
  return capable[0] ? { integration: capable[0], connection: null } : null;
}

/** Whether something stops working or costs money soon. Slots are created by hand, so using the last one breaks nothing. */
export function isSevere(metric: UsageMetric): boolean {
  const level = metricLevel(metric);
  return level === 'over' || (level === 'critical' && !metric.slots);
}

export interface Verdict {
  tone: 'ok' | 'warn' | 'bad' | 'neutral';
  text: string;
  detail: string;
}

/**
 * Answers whether something is wrong. It is `ok` only when every number is known, current and without a problem.
 * `outdated` says that the numbers are too old to speak for now.
 */
export function judgeUsage(report: UsageReport, outdated: boolean): Verdict {
  const { attention, unknown } = reviewUsage(report);
  const total = report.metrics.length;
  if (total === 0) return { tone: 'warn', text: 'No limit could be read', detail: '' };
  const problems: string[] = [];
  if (attention.length > 0) problems.push(`${plural(attention.length, 'limit needs', 'limits need')} attention`);
  if (unknown.length > 0) problems.push(`${unknown.length} could not be read`);
  if (problems.length > 0) {
    return {
      tone: attention.some(isSevere) ? 'bad' : 'warn',
      text: problems.join(', '),
      detail: `out of ${plural(total, 'limit')}`,
    };
  }
  const detail = `${plural(total, 'limit')} checked`;
  if (outdated) return { tone: 'neutral', text: 'All good when last read', detail };
  if (report.warnings.length > 0) return { tone: 'neutral', text: 'No problem found, but read the note below', detail };
  return { tone: 'ok', text: 'All good', detail };
}

export interface ServiceUsage {
  service: string;
  metrics: UsageMetric[];
}

/** Services in the order of the report. Those without any use are separate; an unknown number is not "no use". */
export function groupByService(metrics: UsageMetric[]): { used: ServiceUsage[]; unused: ServiceUsage[] } {
  const services = [...new Set(metrics.map(({ service }) => service))].map((service) => ({
    service,
    metrics: metrics.filter((metric) => metric.service === service),
  }));
  const isUnused = (group: ServiceUsage) => group.metrics.every(({ used }) => used === 0);
  return { used: services.filter((group) => !isUnused(group)), unused: services.filter(isUnused) };
}

/** The item that is closer to its own limit than all items together are to the common one. */
export function tightestItem(metric: UsageMetric): UsageItem | null {
  const share = metricShare(metric);
  if (metric.used === null || share === null || share <= usageShare(metric.used, metric.limit)) return null;
  return metric.items[0] ?? null;
}

/** The app from the address, or else the one that comes closest to a limit. */
export function chooseApp(report: UsageReport, key: string | null): UsageApp | null {
  const apps = report.apps ?? [];
  const share = (app: UsageApp) => {
    const [highest] = usageOfApp(report, app);
    return highest ? usageShare(highest.used, highest.metric.limit) : 0;
  };
  return apps.find((app) => app.key === key) ?? apps.toSorted((a, b) => share(b) - share(a) || 0)[0] ?? null;
}
