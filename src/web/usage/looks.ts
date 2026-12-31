import { CircleAlert, CircleHelp, CircleX } from 'lucide-react';
import { metricLevel, metricShare, type UsageMetric } from '../../shared/usage';
import type { StatusLook } from '../ui/status';
import { isSevere } from './summary';

export const notRead: StatusLook = { label: 'Not read', tone: 'warn', icon: CircleHelp };

/** Null while there is nothing to say about a metric. */
export function metricLook(metric: UsageMetric): StatusLook | null {
  const tone = isSevere(metric) ? 'bad' : 'warn';
  switch (metricLevel(metric)) {
    case 'ok':
      return null;
    case 'unknown':
      return notRead;
    case 'warn':
      return { label: 'Getting close', tone, icon: CircleAlert };
    case 'critical':
      return { label: metric.slots ? 'None left' : 'Almost used up', tone, icon: CircleAlert };
    case 'over':
      return { label: metricShare(metric) === 1 ? 'Limit reached' : 'Over the limit', tone, icon: CircleX };
  }
}
