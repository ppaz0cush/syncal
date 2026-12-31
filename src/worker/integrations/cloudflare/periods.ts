import { addDays, toLocalDate, zonedToInstant, type LocalDate } from '../../../shared/time';
import type { ListItem } from './resources';

const DAY_MS = 86_400_000;
/** Longest range that the analytics accept. */
const MAX_PERIOD_DAYS = 32;

/** Cloudflare counts in UTC, whatever the time zone of the app is. */
export interface Periods {
  today: LocalDate;
  tomorrowStart: number;
  month: LocalDate;
  monthStart: number;
  nextMonthStart: number;
}

export interface BillingPeriod {
  start: number;
  end: number;
  /** False when the calendar month stands in for a billing period that is not known. */
  isKnown: boolean;
}

const startOf = (date: LocalDate) => zonedToInstant(date, '00:00', 'UTC');
const monthOf = (date: LocalDate) => `${date.slice(0, 7)}-01`;

export function periodsAt(now: number): Periods {
  const today = toLocalDate(now, 'UTC');
  const month = monthOf(today);
  return {
    today,
    tomorrowStart: startOf(addDays(today, 1)),
    month,
    monthStart: startOf(month),
    nextMonthStart: startOf(monthOf(addDays(month, 31))),
  };
}

type Subscription = ListItem<'subscriptions'>;

const planOf = ({ rate_plan: plan }: Subscription) => plan?.id?.toLowerCase() ?? '';
const isActive = ({ state }: Subscription) => !['cancelled', 'expired', 'failed'].includes(state?.toLowerCase() ?? '');

export function hasPaidWorkers(subscriptions: Subscription[]): boolean {
  return subscriptions.some(
    (subscription) =>
      isActive(subscription) && planOf(subscription).includes('workers') && !planOf(subscription).includes('free'),
  );
}

/** The period in which R2 is being billed now. */
export function r2Period(subscriptions: Subscription[], now: number): BillingPeriod {
  for (const subscription of subscriptions) {
    const { current_period_start: start, current_period_end: end } = subscription;
    if (!planOf(subscription).startsWith('r2') || !isActive(subscription) || !start || !end) continue;
    if (start <= now && now < end && end - start <= MAX_PERIOD_DAYS * DAY_MS) return { start, end, isKnown: true };
  }
  const { monthStart, nextMonthStart } = periodsAt(now);
  return { start: monthStart, end: nextMonthStart, isKnown: false };
}
