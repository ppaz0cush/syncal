import { describe, expect, it } from 'vitest';
import { describeSchedule, nextRunAfter, scheduleSchema } from '../../src/shared/schedule';
import {
  addDays,
  daysBetween,
  isLocalDate,
  offsetMinutes,
  toLocalDate,
  zonedToInstant,
} from '../../src/shared/time';

const VN = 'Asia/Ho_Chi_Minh';

describe('time zone conversion', () => {
  it('switches the local date at midnight in Vietnam, not at midnight UTC', () => {
    expect(toLocalDate(Date.parse('2027-01-02T16:59:59Z'), VN)).toBe('2027-01-02');
    expect(toLocalDate(Date.parse('2027-01-02T17:00:00Z'), VN)).toBe('2027-01-03');
    expect(offsetMinutes(Date.parse('2027-01-02T17:00:00Z'), VN)).toBe(420);
  });

  it('converts wall-clock times across daylight saving changes', () => {
    expect(zonedToInstant('2027-01-03', '06:00', VN)).toBe(Date.parse('2027-01-02T23:00:00Z'));
    expect(zonedToInstant('2027-03-14', '06:00', 'America/New_York')).toBe(Date.parse('2027-03-14T10:00:00Z'));
    expect(zonedToInstant('2027-03-13', '06:00', 'America/New_York')).toBe(Date.parse('2027-03-13T11:00:00Z'));
  });

  it('does calendar arithmetic across months, leap days and years', () => {
    expect(addDays('2027-01-10', -30)).toBe('2026-12-11');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(daysBetween('2026-12-31', '2027-01-01')).toBe(1);
    expect(daysBetween('2027-01-10', '2027-01-03')).toBe(-7);
  });

  it('rejects impossible calendar dates', () => {
    expect(isLocalDate('2028-02-29')).toBe(true);
    expect(isLocalDate('2027-02-29')).toBe(false);
    expect(isLocalDate('2027-1-3')).toBe(false);
  });
});

describe('nextRunAfter', () => {
  it('fires daily at the local time, strictly after the given instant', () => {
    const daily = { kind: 'daily', time: '06:00' } as const;
    const slot = Date.parse('2027-01-02T23:00:00Z');
    expect(nextRunAfter(daily, slot - 1, VN)).toBe(slot);
    expect(nextRunAfter(daily, slot, VN)).toBe(slot + 86_400_000);
  });

  it('finds the next matching weekday, including a full week ahead', () => {
    const mondays = { kind: 'weekly', days: [1], time: '06:00' } as const;
    // 2027-01-04 is a Monday.
    const slot = zonedToInstant('2027-01-04', '06:00', VN);
    expect(nextRunAfter({ ...mondays, days: [1] }, slot - 1, VN)).toBe(slot);
    expect(nextRunAfter({ ...mondays, days: [1] }, slot, VN)).toBe(slot + 7 * 86_400_000);
  });

  it('never fires for manual schedules', () => {
    expect(nextRunAfter({ kind: 'manual' }, 0, VN)).toBeNull();
  });

  it('rejects unusable schedules', () => {
    expect(scheduleSchema.safeParse({ kind: 'daily', time: '24:00' }).success).toBe(false);
    expect(scheduleSchema.safeParse({ kind: 'interval', minutes: 1 }).success).toBe(false);
    expect(scheduleSchema.safeParse({ kind: 'weekly', days: [], time: '06:00' }).success).toBe(false);
  });

  it('describes weekly schedules starting on Monday', () => {
    expect(describeSchedule({ kind: 'weekly', days: [0, 3, 1], time: '06:00' })).toBe('Mon, Wed, Sun at 06:00');
  });
});
