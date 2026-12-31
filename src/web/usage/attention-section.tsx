import { reviewUsage, type UsageMetric, type UsageReport } from '../../shared/usage';
import { Status } from '../ui/status';
import { notRead } from './looks';
import { MetricRow } from './metric-row';

/** Everything that is not fine, most urgent first. */
export function AttentionSection({ report }: { report: UsageReport }) {
  const { attention, unknown } = reviewUsage(report);
  if (attention.length === 0 && unknown.length === 0) return null;
  // One missing permission can hide many limits, so its explanation appears only once.
  const problems = Map.groupBy(unknown, (metric) => metric.problem ?? 'The reason is not known.');
  return (
    <section aria-labelledby="usage-attention">
      <h2 id="usage-attention" className="mb-2 text-base font-semibold">
        Needs attention
      </h2>
      <ul className="border-t">
        {attention.map((metric) => (
          <MetricRow key={metric.id} metric={metric} withService />
        ))}
        {[...problems].map(([problem, metrics]) => (
          <li key={problem} className="border-b py-2">
            <Status look={notRead} />
            <p>{describe(metrics)}</p>
            <p className="text-muted [overflow-wrap:anywhere]">{problem}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 'D1: Rows read, Rows written; R2: Storage' */
function describe(metrics: UsageMetric[]): string {
  return [...Map.groupBy(metrics, ({ service }) => service)]
    .map(([service, list]) => `${service}: ${list.map(({ name }) => name).join(', ')}`)
    .join('; ');
}
