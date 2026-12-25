import { isLocalDate, type LocalDate } from '../../shared/time';

/** Reads a typed date such as '3/1/2027', '03.01.2027' or '03012027' as day, month, year. */
export function parseDayMonthYear(text: string): LocalDate | null {
  const match = /^\s*(\d{1,2})[/.\-\s](\d{1,2})[/.\-\s](\d{4})\s*$/.exec(text) ?? /^\s*(\d{2})(\d{2})(\d{4})\s*$/.exec(text);
  if (!match) return null;
  const date = `${match[3]}-${match[2]!.padStart(2, '0')}-${match[1]!.padStart(2, '0')}`;
  return isLocalDate(date) ? date : null;
}

/** Reads a typed 24-hour time such as '6:00', '06.00', '0600' or '6' and returns 'HH:mm'. */
export function parseTimeOfDay(text: string): string | null {
  const match = /^\s*(\d{1,2})(?:[:.h](\d{2}))?\s*$/.exec(text) ?? /^\s*(\d{1,2})(\d{2})\s*$/.exec(text);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** A whole number within limits, or null. Accepts only digits, unlike Number(). */
export function parseWholeNumber(text: string, min: number, max: number): number | null {
  if (!/^\s*\d{1,9}\s*$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}
