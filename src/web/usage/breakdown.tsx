import { useState } from 'react';
import { usageShare, type UsageMetric } from '../../shared/usage';
import { TextButton } from '../ui/button';
import { formatAmount, formatLimit, formatShare } from './format';

const FIRST = 10;

/** Which resources used how much of one limit. */
export function Breakdown({ metric }: { metric: UsageMetric }) {
  const [all, setAll] = useState(false);
  const { items, itemLimit, limit, unit } = metric;
  const label = metric.itemsLabel ?? 'resources';
  return (
    <div>
      <table className="w-full max-w-2xl border-collapse">
        <caption className="sr-only">
          {metric.service} {metric.name} by {label}
        </caption>
        <thead className="border-b text-xs text-muted">
          <tr className="align-bottom">
            <th scope="col" className="py-1 pr-3 first-letter:uppercase">
              {label}
            </th>
            <th scope="col" className="py-1 pl-3 text-right">
              Used
            </th>
            {limit > 0 && (
              <th scope="col" className="py-1 pl-3 text-right">
                Of {formatLimit(limit, unit)}
              </th>
            )}
            {itemLimit !== null && (
              <th scope="col" className="py-1 pl-3 text-right">
                Of its own {formatLimit(itemLimit, unit)}
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {(all ? items : items.slice(0, FIRST)).map((item) => (
            <tr key={item.key} className="border-b align-top">
              <td className="py-1 pr-3 [overflow-wrap:anywhere]">{item.name}</td>
              <td className="py-1 pl-3 text-right whitespace-nowrap">{formatAmount(item.used, unit)}</td>
              {limit > 0 && <td className="py-1 pl-3 text-right">{formatShare(usageShare(item.used, limit))}</td>}
              {itemLimit !== null && (
                <td className="py-1 pl-3 text-right">{formatShare(usageShare(item.used, itemLimit))}</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {!all && items.length > FIRST && (
        <TextButton className="mt-1" onClick={() => setAll(true)}>
          Show all {items.length} {label}
        </TextButton>
      )}
    </div>
  );
}
