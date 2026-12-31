import { ChevronDown } from 'lucide-react';
import type { UsageMetric } from '../../shared/usage';
import { Badge, MetricRow } from './metric-row';
import { groupByService, type ServiceUsage } from './summary';

export function LimitsSection({ metrics }: { metrics: UsageMetric[] }) {
  const { used, unused } = groupByService(metrics);
  if (metrics.length === 0) return null;
  return (
    <section aria-labelledby="usage-limits">
      <h2 id="usage-limits" className="text-base font-semibold">
        All limits
      </h2>
      <p className="mb-3 text-muted">
        <Badge>Blocks</Badge> Above the limit, requests fail. <Badge>Bills</Badge> Above the limit, the account is charged.
      </p>
      <div className="space-y-5">
        {used.map((group) => (
          <ServiceGroup key={group.service} {...group} />
        ))}
        {unused.length > 0 && (
          <details className="group border-y">
            <summary className="flex cursor-pointer list-none items-start gap-3 py-2 hover:bg-hover touch:min-h-10 [&::-webkit-details-marker]:hidden">
              <span className="min-w-0 flex-1">
                <span className="font-semibold">Not used</span>{' '}
                <span className="text-muted">{unused.map(({ service }) => service).join(', ')}</span>
              </span>
              <ChevronDown size={14} aria-hidden className="mt-0.5 shrink-0 text-muted group-open:rotate-180" />
            </summary>
            <div className="space-y-5 pt-3 pb-4">
              {unused.map((group) => (
                <ServiceGroup key={group.service} {...group} />
              ))}
            </div>
          </details>
        )}
      </div>
    </section>
  );
}

function ServiceGroup({ service, metrics }: ServiceUsage) {
  return (
    <div>
      <h3 className="mb-1 font-semibold">{service}</h3>
      <ul className="border-t">
        {metrics.map((metric) => (
          <MetricRow key={metric.id} metric={metric} />
        ))}
      </ul>
    </div>
  );
}
