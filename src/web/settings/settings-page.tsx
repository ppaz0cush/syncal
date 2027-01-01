import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { appSettingsSchema, PASSWORD_MIN_LENGTH, passwordSchema, type AppSettings } from '../../shared/api';
import { offsetMinutes } from '../../shared/time';
import { api, errorMessage, fieldError, hasCode, retryAfterSeconds } from '../api/client';
import { keys, queryClient, sessionsQuery, settingsQuery } from '../api/queries';
import { describeUserAgent, formatOffset } from '../lib/format';
import { useCountdown } from '../lib/hooks';
import { parseWholeNumber } from '../lib/parse';
import { setTheme, useTheme, type Theme } from '../lib/theme';
import { useSignOut } from '../shell/shell';
import { Button } from '../ui/button';
import { Combobox } from '../ui/combobox';
import { ErrorNotice, LoadError, SkeletonRows } from '../ui/feedback';
import { Field, Input, PasswordInput } from '../ui/field';
import { Page } from '../ui/page';
import { DateTime } from '../ui/time';
import { useToast } from '../ui/toast';
import { DataSection } from './data-section';
import { Section } from './section';

export function SettingsPage() {
  const signOut = useSignOut();
  const { data: settings } = useQuery(settingsQuery);
  return (
    <Page title="Settings" narrow>
      {settings && <GeneralSection key={`${settings.timeZone} ${settings.retentionDays}`} settings={settings} />}
      <ThemeSection />
      <PasswordSection />
      <SessionsSection />
      <DataSection />
      <Section title="Sign out" description="Ends the session on this device. Automations keep running.">
        <Button busy={signOut.isPending} onClick={() => signOut.mutate()}>
          Sign out
        </Button>
      </Section>
    </Page>
  );
}

/** Browsers may list only the old name of a zone, for example Asia/Saigon, so both names are always offered. */
function timeZoneOptions(current: string) {
  const now = Date.now();
  const zones = new Set([...Intl.supportedValuesOf('timeZone'), 'Asia/Ho_Chi_Minh', 'UTC', current]);
  return [...zones]
    .sort((a, b) => a.localeCompare(b, 'en'))
    .map((zone) => ({ value: zone, label: zone, detail: formatOffset(offsetMinutes(now, zone)) }));
}

function GeneralSection({ settings }: { settings: AppSettings }) {
  const toast = useToast();
  const options = useMemo(() => timeZoneOptions(settings.timeZone), [settings.timeZone]);
  const [timeZone, setTimeZone] = useState(settings.timeZone);
  const [retention, setRetention] = useState(String(settings.retentionDays));
  const retentionDays = parseWholeNumber(retention, 1, 3650);
  const changed = timeZone !== settings.timeZone || retentionDays !== settings.retentionDays;

  const save = useMutation({
    mutationFn: api.saveSettings,
    onSuccess: (saved) => {
      queryClient.setQueryData(keys.settings, saved);
      // Next runs and every date-based calculation depend on the time zone.
      for (const queryKey of [keys.automations, ['automation'], ['automation-data']]) {
        void queryClient.invalidateQueries({ queryKey });
      }
      toast.success('Settings saved.');
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const input = appSettingsSchema.safeParse({ timeZone, retentionDays });
    if (input.success && changed && !save.isPending) save.mutate(input.data);
  };

  return (
    <Section title="General" description="Dates, reminders and schedules follow the time zone of the app.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Time zone" error={fieldError(save.error, 'timeZone')} className="max-w-sm">
          {(control) => <Combobox {...control} options={options} value={timeZone} onChange={setTimeZone} />}
        </Field>
        <Field
          label="Keep the execution history for (days)"
          help="Older runs are deleted. The records that prevent duplicate work are always kept."
          error={retentionDays === null ? 'Enter a number from 1 to 3650' : fieldError(save.error, 'retentionDays')}
          className="max-w-sm"
        >
          {(control) => (
            <Input
              {...control}
              inputMode="numeric"
              className="max-w-24"
              value={retention}
              onChange={(event) => setRetention(event.target.value)}
            />
          )}
        </Field>
        {save.isError && <ErrorNotice error={save.error} title="The settings were not saved" />}
        <Button type="submit" variant="primary" disabled={!changed || retentionDays === null} busy={save.isPending}>
          Save
        </Button>
      </form>
    </Section>
  );
}

const themes: { value: Theme; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

function ThemeSection() {
  const theme = useTheme();
  return (
    <Section title="Theme" description="Stored in this browser only.">
      <fieldset>
        <legend className="sr-only">Theme</legend>
        <div className="inline-flex rounded-md border">
          {themes.map(({ value, label }) => (
            <label
              key={value}
              className="flex h-8 items-center px-3 text-muted not-first:border-l first:rounded-l-[5px] last:rounded-r-[5px] hover:text-fg has-checked:bg-accent-soft has-checked:font-medium has-checked:text-accent has-focus-visible:outline-2 has-focus-visible:outline-accent touch:h-10 touch:px-4"
            >
              <input
                type="radio"
                name="theme"
                className="sr-only"
                checked={theme === value}
                onChange={() => setTheme(value)}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
    </Section>
  );
}

function PasswordSection() {
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeated, setRepeated] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const change = useMutation({
    mutationFn: api.changePassword,
    onSuccess: () => {
      setCurrent('');
      setNext('');
      setRepeated('');
      setSubmitted(false);
      void queryClient.invalidateQueries({ queryKey: keys.sessions });
      toast.success('Password changed. All other sessions are signed out and all apps are disconnected.');
    },
  });
  const wait = useCountdown(retryAfterSeconds(change.error), change.submittedAt);
  const nextIssue = passwordSchema.safeParse(next).error?.issues[0]?.message;
  const repeatIssue = next === repeated ? undefined : 'The passwords do not match';
  const wrong = hasCode(change.error, 'invalid_password');
  const limited = hasCode(change.error, 'too_many_attempts');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (change.isPending || wait > 0 || !current || nextIssue || repeatIssue) return;
    change.mutate({ currentPassword: current, newPassword: next });
  };

  return (
    <Section title="Password" description="Changing it signs out all other sessions and disconnects all apps.">
      <form onSubmit={submit} className="max-w-sm space-y-4">
        <input hidden readOnly type="text" name="username" autoComplete="username" value="syncal" />
        <Field
          label="Current password"
          error={submitted && !current ? 'Enter your current password' : wrong ? errorMessage(change.error) : null}
        >
          {(control) => (
            <PasswordInput
              {...control}
              autoComplete="current-password"
              maxLength={200}
              value={current}
              onChange={(event) => setCurrent(event.target.value)}
            />
          )}
        </Field>
        <Field
          label="New password"
          help={`At least ${PASSWORD_MIN_LENGTH} characters`}
          error={submitted ? nextIssue : null}
        >
          {(control) => (
            <PasswordInput
              {...control}
              autoComplete="new-password"
              maxLength={200}
              value={next}
              onChange={(event) => setNext(event.target.value)}
            />
          )}
        </Field>
        <Field label="Repeat the new password" error={submitted && !nextIssue ? repeatIssue : null}>
          {(control) => (
            <PasswordInput
              {...control}
              autoComplete="new-password"
              maxLength={200}
              value={repeated}
              onChange={(event) => setRepeated(event.target.value)}
            />
          )}
        </Field>
        {change.isError && !wrong && !(limited && wait === 0) && <ErrorNotice error={change.error} />}
        <Button type="submit" variant="primary" busy={change.isPending} disabled={wait > 0}>
          {wait > 0 ? `Try again in ${wait} s` : 'Change password'}
        </Button>
      </form>
    </Section>
  );
}

function SessionsSection() {
  const toast = useToast();
  const sessions = useQuery(sessionsQuery);
  const refresh = () => queryClient.invalidateQueries({ queryKey: keys.sessions });
  const revoke = useMutation({
    mutationFn: api.revokeSession,
    onSuccess: async () => {
      await refresh();
      toast.success('The session is signed out.');
    },
    onError: (error) => toast.failure('Signing out the session', error),
  });
  const revokeOthers = useMutation({
    mutationFn: api.revokeOtherSessions,
    onSuccess: async () => {
      await refresh();
      toast.success('All other sessions are signed out.');
    },
    onError: (error) => toast.failure('Signing out the other sessions', error),
  });

  return (
    <Section title="Active sessions" description="Every browser that is signed in.">
      {sessions.isPending ? (
        <SkeletonRows rows={2} className="h-14" label="Loading the sessions" />
      ) : !sessions.data ? (
        <LoadError
          error={sessions.error}
          what="The sessions"
          onRetry={() => void sessions.refetch()}
          busy={sessions.isFetching}
        />
      ) : (
        <>
          <ul className="-mt-2">
            {sessions.data.map((session) => {
              const device = describeUserAgent(session.userAgent);
              return (
                <li key={session.id} className="flex items-center justify-between gap-4 border-b py-2">
                  <div className="min-w-0">
                    <p className="font-medium">{device}</p>
                    <p className="text-muted">
                      Signed in <DateTime at={session.createdAt} />
                      {session.current ? (
                        ''
                      ) : (
                        <>
                          , last used <DateTime at={session.lastSeenAt} />
                        </>
                      )}
                    </p>
                  </div>
                  {session.current ? (
                    <span className="shrink-0 text-muted">This session</span>
                  ) : (
                    <Button
                      size="sm"
                      aria-label={`Sign out ${device}`}
                      busy={revoke.isPending && revoke.variables === session.id}
                      onClick={() => revoke.mutate(session.id)}
                    >
                      Sign out
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          {sessions.data.some((session) => !session.current) && (
            <Button className="mt-3" busy={revokeOthers.isPending} onClick={() => revokeOthers.mutate()}>
              Sign out all other sessions
            </Button>
          )}
        </>
      )}
    </Section>
  );
}
