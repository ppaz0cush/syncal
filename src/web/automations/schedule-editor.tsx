import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import type { AutomationDetail } from '../../shared/api';
import { describeSchedule, nextRunAfter, scheduleSchema, type Schedule } from '../../shared/schedule';
import { api } from '../api/client';
import { storeAutomation } from '../api/queries';
import { formatDateTime, formatUntil } from '../lib/format';
import { useNow, useTimeZone } from '../lib/hooks';
import { parseWholeNumber } from '../lib/parse';
import { Button } from '../ui/button';
import { cx } from '../ui/cx';
import { ErrorNotice } from '../ui/feedback';
import { Field, Input, Select, TimeInput } from '../ui/field';
import { DateTime, Until } from '../ui/time';
import { useToast } from '../ui/toast';
import { SettingRow } from './setting-row';

const kinds: { kind: Schedule['kind']; label: string }[] = [
  { kind: 'daily', label: 'Every day' },
  { kind: 'weekly', label: 'On some days of the week' },
  { kind: 'interval', label: 'At an interval' },
  { kind: 'manual', label: 'Only by hand' },
];

const units = [
  { minutes: 1, label: 'minutes' },
  { minutes: 60, label: 'hours' },
  { minutes: 1440, label: 'days' },
];

/** Monday first. */
const days: [number, string, string][] = [
  [1, 'Mon', 'Monday'],
  [2, 'Tue', 'Tuesday'],
  [3, 'Wed', 'Wednesday'],
  [4, 'Thu', 'Thursday'],
  [5, 'Fri', 'Friday'],
  [6, 'Sat', 'Saturday'],
  [0, 'Sun', 'Sunday'],
];

export function ScheduleRow({ automation }: { automation: AutomationDetail }) {
  const [open, setOpen] = useState(false);
  const { schedule, nextRunAt, followUpAt, enabled } = automation;
  return (
    <SettingRow
      label="Schedule"
      open={open}
      onToggle={setOpen}
      openLabel="Edit"
      summary={
        <>
          {describeSchedule(schedule)}
          <span className="text-muted">
            {nextRunAt !== null ? (
              <>
                {' · next run '}
                <Until at={nextRunAt} />, <DateTime at={nextRunAt} />
              </>
            ) : (
              !enabled && schedule.kind !== 'manual' && ' · starts when enabled'
            )}
          </span>
          {followUpAt !== null && (
            <span className="text-warn">
              {' · follow-up run '}
              <Until at={followUpAt} />, <DateTime at={followUpAt} />
            </span>
          )}
        </>
      }
    >
      <ScheduleForm automation={automation} onDone={() => setOpen(false)} />
    </SettingRow>
  );
}

function splitInterval(minutes: number) {
  const unit = units.findLast((candidate) => minutes % candidate.minutes === 0)!;
  return { amount: String(minutes / unit.minutes), unit: unit.minutes };
}

function ScheduleForm({ automation, onDone }: { automation: AutomationDetail; onDone: () => void }) {
  const current = automation.schedule;
  const timeZone = useTimeZone();
  const now = useNow();
  const toast = useToast();
  const [kind, setKind] = useState(current.kind);
  const [time, setTime] = useState('time' in current ? current.time : '06:00');
  const [timeInvalid, setTimeInvalid] = useState(false);
  const [weekdays, setWeekdays] = useState(current.kind === 'weekly' ? current.days : [1, 2, 3, 4, 5]);
  const [interval, setIntervalValue] = useState(splitInterval(current.kind === 'interval' ? current.minutes : 360));
  const save = useMutation({
    mutationFn: (schedule: Schedule) => api.saveSchedule(automation.id, schedule),
    onSuccess: (updated) => {
      storeAutomation(updated);
      toast.success(`Schedule saved: ${describeSchedule(updated.schedule)}.`);
      onDone();
    },
  });

  const amount = parseWholeNumber(interval.amount, 1, 10_080);
  const minutes = (amount ?? 0) * interval.unit;
  const draft: Schedule =
    kind === 'manual'
      ? { kind }
      : kind === 'interval'
        ? { kind, minutes }
        : kind === 'daily'
          ? { kind, time }
          : { kind, days: weekdays, time };
  const valid = scheduleSchema.safeParse(draft).success && !('time' in draft && timeInvalid);
  const next = valid ? nextRunAfter(draft, now, timeZone) : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (valid && !save.isPending) save.mutate(draft);
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="flex flex-wrap items-start gap-3">
        <Field label="Run" className="w-56 max-w-full">
          {(control) => (
            <Select
              {...control}
              wrapperClassName="w-full"
              value={kind}
              onChange={(event) => setKind(event.target.value as Schedule['kind'])}
            >
              {kinds.map((option) => (
                <option key={option.kind} value={option.kind}>
                  {option.label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {kind === 'interval' && (
          <>
            <Field
              label="Every"
              className="w-24"
              error={amount === null || minutes < 5 || minutes > 10_080 ? '5 min to 7 days' : null}
            >
              {(control) => (
                <Input
                  {...control}
                  inputMode="numeric"
                  value={interval.amount}
                  onChange={(event) => setIntervalValue({ ...interval, amount: event.target.value })}
                />
              )}
            </Field>
            <Field label="Unit" className="w-28">
              {(control) => (
                <Select
                  {...control}
                  wrapperClassName="w-full"
                  value={interval.unit}
                  onChange={(event) => setIntervalValue({ ...interval, unit: Number(event.target.value) })}
                >
                  {units.map((unit) => (
                    <option key={unit.minutes} value={unit.minutes}>
                      {unit.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </>
        )}
        {kind === 'weekly' && (
          <fieldset className="min-w-0">
            <legend className="mb-1 font-medium">Days</legend>
            <div className="flex flex-wrap gap-1">
              {days.map(([day, short, long]) => {
                const checked = weekdays.includes(day);
                return (
                  <label
                    key={day}
                    className={cx(
                      'flex h-8 min-w-11 items-center justify-center rounded-md border px-2 select-none has-focus-visible:outline-2 has-focus-visible:outline-accent touch:h-10',
                      checked ? 'border-accent bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-hover',
                    )}
                  >
                    <input
                      type="checkbox"
                      className="sr-only"
                      aria-label={long}
                      checked={checked}
                      onChange={() =>
                        setWeekdays(checked ? weekdays.filter((item) => item !== day) : [...weekdays, day])
                      }
                    />
                    {short}
                  </label>
                );
              })}
            </div>
            {weekdays.length === 0 && <p className="mt-1 text-xs text-bad">Choose at least one day</p>}
          </fieldset>
        )}
        {(kind === 'daily' || kind === 'weekly') && (
          <Field label="At" className="w-24" error={timeInvalid ? 'Use 00:00 to 23:59' : null}>
            {(control) => <TimeInput {...control} value={time} onChange={setTime} onInvalid={setTimeInvalid} />}
          </Field>
        )}
      </div>
      <p className="text-muted" aria-live="polite">
        {!valid
          ? 'Complete the schedule to see the next run.'
          : next === null
            ? 'This automation runs only when you start it.'
            : `${automation.enabled ? 'Next run' : 'Would run next'} on ${formatDateTime(next, timeZone)}, ${formatUntil(next, now)}. Times are in ${timeZone}.`}
      </p>
      {save.isError && <ErrorNotice error={save.error} title="The schedule was not saved" />}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" busy={save.isPending} disabled={!valid}>
          Save schedule
        </Button>
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </form>
  );
}
