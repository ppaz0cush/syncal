import { RUN_STATUSES, type RunQuery, type RunStatus } from '../../shared/api';
import { addDays, isLocalDate, zonedToInstant, type LocalDate } from '../../shared/time';

/** Filters of the execution history as they appear in the address bar. Dates are days in the app time zone. */
export interface HistoryFilters {
  automation: string | null;
  status: RunStatus | null;
  from: LocalDate | null;
  to: LocalDate | null;
}

export function readFilters(params: URLSearchParams): HistoryFilters {
  const date = (key: string) => {
    const value = params.get(key);
    return value !== null && isLocalDate(value) ? value : null;
  };
  return {
    automation: params.get('automation') || null,
    status: RUN_STATUSES.find((status) => status === params.get('status')) ?? null,
    from: date('from'),
    to: date('to'),
  };
}

export function writeFilters(filters: HistoryFilters): URLSearchParams {
  return new URLSearchParams(Object.entries(filters).filter((entry): entry is [string, string] => entry[1] !== null));
}

/** Both days are included completely, in either order. */
export function toRunQuery(filters: HistoryFilters, timeZone: string): Omit<RunQuery, 'cursor' | 'limit'> {
  let { from, to } = filters;
  if (from && to && from > to) [from, to] = [to, from];
  return {
    ...(filters.automation ? { automationId: filters.automation } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    ...(from ? { from: zonedToInstant(from, '00:00', timeZone) } : {}),
    ...(to ? { to: zonedToInstant(addDays(to, 1), '00:00', timeZone) } : {}),
  };
}
