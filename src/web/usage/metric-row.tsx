import { ChevronDown } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { usageShare, type UsageMetric } from '../../shared/usage';
import { formatDateTime, formatUntil } from '../lib/format';
import { useNow, useTimeZone } from '../lib/hooks';
import { cx } from '../ui/cx';
import { Status } from '../ui/status';
import { DateTime } from '../ui/time';
import { Breakdown } from './breakdown';
import { formatAmount, formatLeft, formatLimit, formatShare } from './format';
import { metricLook, notRead } from './looks';
import { ShareCells } from './share-bar';
import { isSevere, tightestItem } from './summary';

/** One line on wide screens. On small ones: name and percentage, the bar, then the numbers. */
export const rowGrid = cx(
  'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2',
  'lg:min-h-9 touch:min-h-10 lg:grid-cols-[minmax(0,1.4fr)_10.5rem_minmax(4rem,1fr)_3rem_8.5rem_7.5rem] lg:gap-x-4 lg:py-1.5',
);

export function MetricRow({ metric, withService = false }: { metric: UsageMetric; withService?: boolean }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { service, name, used, limit, unit } = metric;
  const title = (
    <span>
      {withService && <span className="text-muted">{service} </span>}
      {name}
    </span>
  );
  if (used === null) {
    return (
      <li className={cx('border-b', rowGrid)}>
        <Name metric={metric}>{title}</Name>
        <span className="lg:text-right">
          <Status look={notRead} />
        </span>
        <span className="text-muted max-lg:col-span-2 lg:col-span-2">limit {formatLimit(limit, unit)}</span>
      </li>
    );
  }

  const expandable = metric.items.length > 0 || metric.estimate !== null;
  const look = metricLook(metric);
  const tightest = tightestItem(metric);
  // When a single item is the problem, the common limit is fine and its bar stays calm.
  const tone = look === null || tightest ? 'normal' : isSevere(metric) ? 'bad' : 'warn';
  return (
    <li className="border-b">
      <div className={cx('relative', rowGrid, expandable && 'hover:bg-hover')}>
        <Name metric={metric}>
          {expandable ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={`${id}-details`}
              onClick={() => setOpen(!open)}
              className="text-left after:absolute after:inset-0"
            >
              {title}
              <ChevronDown
                size={14}
                aria-hidden
                className={cx('ml-1 inline align-[-0.15em] text-muted', open && 'rotate-180')}
              />
            </button>
          ) : (
            title
          )}
        </Name>
        <div className="flex flex-wrap gap-x-3 max-lg:row-start-3 lg:contents">
          <Amount used={used} metric={metric} />
          <span className="text-muted lg:order-1">{formatLeft(used, metric)}</span>
        </div>
        <ShareCells share={limit > 0 ? usageShare(used, limit) : Infinity} label={`${service}: ${name}`} tone={tone} />
        <span className="text-right text-muted max-lg:row-start-3 lg:order-1">
          <Reset metric={metric} />
        </span>
        {look && (
          <p className="col-span-full flex flex-wrap gap-x-2 max-lg:row-start-4 lg:order-1">
            <Status look={look} />
            {tightest && metric.itemLimit !== null && (
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {tightest.name} uses {formatAmount(tightest.used, unit)} of its own {formatLimit(metric.itemLimit, unit)} (
                {formatShare(usageShare(tightest.used, metric.itemLimit))})
              </span>
            )}
          </p>
        )}
      </div>
      {expandable && (
        <div id={`${id}-details`} hidden={!open} className="space-y-2 pt-1 pb-4 lg:pl-4">
          {open && <Details metric={metric} />}
        </div>
      )}
    </li>
  );
}

function Name({ metric, children }: { metric: UsageMetric; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 [overflow-wrap:anywhere]">
      {children}
      <Badge>{metric.overLimit === 'blocks' ? 'Blocks' : 'Bills'}</Badge>
      {metric.estimate !== null && <Badge>Estimated</Badge>}
    </div>
  );
}

export function Badge({ children }: { children: string }) {
  return <span className="rounded-sm border px-1 text-xs text-muted">{children}</span>;
}

export function Amount({ used, metric: { limit, unit } }: { used: number; metric: UsageMetric }) {
  return (
    <span className="lg:text-right">
      {formatAmount(used, unit === 'bytes' ? unit : 'count')}{' '}
      <span className="text-muted">of {formatLimit(limit, unit)}</span>
    </span>
  );
}

function Reset({ metric: { resetsAt, slots } }: { metric: UsageMetric }) {
  const now = useNow();
  const timeZone = useTimeZone();
  if (slots) return null;
  if (resetsAt === null) return 'no reset';
  return (
    <time dateTime={new Date(resetsAt).toISOString()} title={formatDateTime(resetsAt, timeZone)}>
      {resetsAt <= now ? 'has reset since' : `resets ${formatUntil(resetsAt, now)}`}
    </time>
  );
}

function Details({ metric }: { metric: UsageMetric }) {
  return (
    <>
      {metric.estimate !== null && <p>Estimated: {metric.estimate}</p>}
      {metric.resetsAt !== null && !metric.slots && (
        <p className="text-muted">
          Starts again at 0 on <DateTime at={metric.resetsAt} />.
        </p>
      )}
      {metric.items.length > 0 && <Breakdown metric={metric} />}
    </>
  );
}
