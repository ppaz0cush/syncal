import type { UsageMetric, UsageReport } from '../../../shared/usage';
import { findApps, missingInApps } from './apps';
import type { AccountData } from './collect';
import { LIMITS, UNAVAILABLE, type MetricId } from './limits';
import { readMetrics } from './metrics';
import { hasPaidWorkers } from './periods';

/** Turns what was read from the account into the report. Nothing is read here. */
export function buildReport(data: AccountData): UsageReport {
  const { readAt, accountName, periods, r2Period } = data;
  const readings = readMetrics(data);
  const resetsAt = { day: periods.tomorrowStart, month: periods.nextMonthStart, billing: r2Period.end, never: null };

  const metrics = (Object.keys(LIMITS) as MetricId[]).flatMap((id): UsageMetric[] => {
    const reading = readings[id];
    if (!reading) return [];
    const { resets, estimate, ...limit } = LIMITS[id];
    const notes = [estimate, resets === 'billing' ? billingNote(data) : null].filter((note) => note != null);
    return [
      {
        id,
        unit: 'count',
        slots: false,
        itemsLabel: null,
        itemLimit: null,
        ...limit,
        ...(reading.ok
          ? { used: reading.data.used, problem: null, items: reading.data.items }
          : { used: null, problem: reading.problem, items: [] }),
        resetsAt: resetsAt[resets],
        estimate: notes.length > 0 ? notes.join(' ') : null,
      },
    ];
  });
  return { readAt, accountName, metrics, apps: findApps(data), unavailable: UNAVAILABLE, warnings: findWarnings(data) };
}

function billingNote({ r2Period, lists: { subscriptions } }: AccountData): string | null {
  if (r2Period.isKnown) return null;
  const note = 'The billing period of R2 is not known, so the calendar month in UTC is used.';
  return subscriptions.ok ? note : `${note} ${subscriptions.problem}`;
}

/** The page never says that all is good when there is a warning, so these are only for a report that can mislead. */
function findWarnings(data: AccountData): string[] {
  const { subscriptions, scripts, projects } = data.lists;
  const warnings: string[] = [];
  if (subscriptions.ok && hasPaidWorkers(subscriptions.data)) {
    warnings.push('This account has the Workers Paid plan. The limits shown here are those of the free plan.');
  }
  const missing = missingInApps(data);
  if (missing.length > 0 && (scripts.ok || projects.ok)) {
    warnings.push(`Apps can be missing or shown without everything they use. ${missing.join(' ')}`);
  }
  return warnings;
}
