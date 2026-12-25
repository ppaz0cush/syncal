import { offsetMinutes, toLocalDate, toLocalTime, zonedToInstant, type LocalDate } from '../../../shared/time';

/**
 * Start of a calendar day. In zones that change to summer time at midnight that is 01:00, because 00:00 does not exist.
 */
export function startOfDay(date: LocalDate, timeZone: string): number {
  const midnight = zonedToInstant(date, '00:00', timeZone);
  return toLocalDate(midnight, timeZone) < date ? midnight + 3_600_000 : midnight;
}

/** TickTick's yyyy-MM-dd'T'HH:mm:ssZ, such as 2027-01-03T00:00:00+0700. */
export function formatStartOfDay(date: LocalDate, timeZone: string): string {
  const instant = startOfDay(date, timeZone);
  const offset = offsetMinutes(instant, timeZone);
  const digits = (value: number) => String(value).padStart(2, '0');
  const zone = `${offset < 0 ? '-' : '+'}${digits(Math.floor(Math.abs(offset) / 60))}${digits(Math.abs(offset) % 60)}`;
  return `${date}T${toLocalTime(instant, timeZone)}:00${zone}`;
}

/** Reads a TickTick date such as 2026-03-05T00:00:00.000+0000. Null when it is absent or unreadable. */
export function parseTickTickDate(value: string | null): number | null {
  if (value === null) return null;
  const instant = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(instant) ? null : instant;
}

/** Calendar day of a TickTick date in the given time zone. */
export function dayOf(value: string | null, timeZone: string): LocalDate | null {
  const instant = parseTickTickDate(value);
  return instant === null ? null : toLocalDate(instant, timeZone);
}
