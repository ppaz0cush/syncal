import { z } from 'zod';
import { addDays, dayOfWeek, toLocalDate, zonedToInstant } from './time';

const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a 24-hour time such as 06:00');

export const scheduleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manual') }),
  z.object({ kind: z.literal('interval'), minutes: z.int().min(5).max(10_080) }),
  z.object({ kind: z.literal('daily'), time: timeOfDay }),
  z.object({
    kind: z.literal('weekly'),
    /** 0 = Sunday … 6 = Saturday */
    days: z.array(z.int().min(0).max(6)).min(1).max(7),
    time: timeOfDay,
  }),
]);

export type Schedule = z.infer<typeof scheduleSchema>;

/** First scheduled instant strictly after `after`, or null when the schedule never fires by itself. */
export function nextRunAfter(schedule: Schedule, after: number, timeZone: string): number | null {
  switch (schedule.kind) {
    case 'manual':
      return null;
    case 'interval':
      return after + schedule.minutes * 60_000;
    case 'daily':
    case 'weekly': {
      const today = toLocalDate(after, timeZone);
      for (let offset = 0; offset <= 8; offset++) {
        const date = addDays(today, offset);
        if (schedule.kind === 'weekly' && !schedule.days.includes(dayOfWeek(date))) continue;
        const instant = zonedToInstant(date, schedule.time, timeZone);
        if (instant > after) return instant;
      }
      return null;
    }
  }
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function describeSchedule(schedule: Schedule): string {
  switch (schedule.kind) {
    case 'manual':
      return 'Manual only';
    case 'interval':
      if (schedule.minutes % 1440 === 0) return `Every ${schedule.minutes / 1440} d`;
      if (schedule.minutes % 60 === 0) return `Every ${schedule.minutes / 60} h`;
      return `Every ${schedule.minutes} min`;
    case 'daily':
      return `Daily at ${schedule.time}`;
    case 'weekly': {
      const days = [...new Set(schedule.days)].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
      return `${days.map((day) => DAY_NAMES[day]).join(', ')} at ${schedule.time}`;
    }
  }
}
