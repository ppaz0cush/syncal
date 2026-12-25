import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { PASSWORD_MIN_LENGTH, passwordSchema, type AuthState } from '../../shared/api';
import { api, errorMessage, hasCode, retryAfterSeconds } from '../api/client';
import { resetTo } from '../api/queries';
import { useCountdown } from '../lib/hooks';
import { Button } from '../ui/button';
import { Notice } from '../ui/feedback';
import { Field, PasswordInput } from '../ui/field';
import { APP_NAME } from '../ui/page';

function AuthLayout({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-80 flex-col px-4 pt-[18dvh] pb-10">
      <title>{`${title} · ${APP_NAME}`}</title>
      <p className="flex items-center gap-2 font-semibold">
        <img src="/favicon.svg" alt="" width={20} height={20} />
        {APP_NAME}
      </p>
      <h1 className="mt-6 text-lg font-semibold">{title}</h1>
      {intro && <p className="mt-1 text-muted">{intro}</p>}
      {children}
    </main>
  );
}

/** Lets password managers store the only account of this app. */
function HiddenUsername() {
  return <input hidden readOnly type="text" name="username" autoComplete="username" value={APP_NAME} />;
}

function useSignIn<Input>(mutationFn: (input: Input) => Promise<AuthState>) {
  const mutation = useMutation({ mutationFn, onSuccess: resetTo });
  const wait = useCountdown(retryAfterSeconds(mutation.error), mutation.submittedAt);
  return { ...mutation, wait };
}

function formatWait(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`;
}

function WaitNotice({ seconds }: { seconds: number }) {
  return (
    <Notice tone="warn" title="Too many attempts" className="mt-4">
      <p>
        Try again in <span role="timer">{formatWait(seconds)}</span>.
      </p>
    </Notice>
  );
}

export function LoginPage() {
  const [password, setPassword] = useState('');
  const { mutate, error, isPending, wait } = useSignIn(api.login);
  const wrong = hasCode(error, 'invalid_password');
  const limited = hasCode(error, 'too_many_attempts');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isPending && wait === 0) mutate({ password });
  };

  return (
    <AuthLayout title="Sign in">
      <form onSubmit={submit} className="mt-5">
        <HiddenUsername />
        <Field label="Password" error={wrong ? errorMessage(error) : null}>
          {(control) => (
            <PasswordInput
              {...control}
              name="password"
              autoComplete="current-password"
              autoFocus
              required
              maxLength={200}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          )}
        </Field>
        {wait > 0 && <WaitNotice seconds={wait} />}
        {error && !wrong && !limited && (
          <Notice tone="bad" live className="mt-4">
            {errorMessage(error)}
          </Notice>
        )}
        <Button type="submit" variant="primary" busy={isPending} disabled={wait > 0} className="mt-4 w-full">
          Sign in
        </Button>
      </form>
    </AuthLayout>
  );
}

export function SetupPage() {
  const [setupToken, setSetupToken] = useState('');
  const [password, setPassword] = useState('');
  const [repeated, setRepeated] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const { mutate, error, isPending, wait } = useSignIn(api.setup);

  const passwordIssue = passwordSchema.safeParse(password).error?.issues[0]?.message;
  const repeatIssue = password === repeated ? undefined : 'The passwords do not match';
  const wrongToken = hasCode(error, 'invalid_setup_token');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (isPending || wait > 0 || passwordIssue || repeatIssue) return;
    mutate({ setupToken: setupToken.trim(), password });
  };

  return (
    <AuthLayout
      title="Set up syncal"
      intro="Choose the password that protects this app. The setup token is the SETUP_TOKEN secret of the Worker."
    >
      <form onSubmit={submit} className="mt-5 space-y-4">
        <HiddenUsername />
        <Field label="Setup token" error={wrongToken ? errorMessage(error) : null}>
          {(control) => (
            <PasswordInput
              {...control}
              name="setup-token"
              autoComplete="off"
              autoFocus
              required
              maxLength={200}
              value={setupToken}
              onChange={(event) => setSetupToken(event.target.value)}
            />
          )}
        </Field>
        <Field
          label="New password"
          help={`At least ${PASSWORD_MIN_LENGTH} characters`}
          error={submitted ? passwordIssue : null}
        >
          {(control) => (
            <PasswordInput
              {...control}
              name="new-password"
              autoComplete="new-password"
              required
              maxLength={200}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          )}
        </Field>
        <Field label="Repeat the password" error={submitted && !passwordIssue ? repeatIssue : null}>
          {(control) => (
            <PasswordInput
              {...control}
              name="repeat-password"
              autoComplete="new-password"
              required
              maxLength={200}
              value={repeated}
              onChange={(event) => setRepeated(event.target.value)}
            />
          )}
        </Field>
        {wait > 0 && <WaitNotice seconds={wait} />}
        {hasCode(error, 'already_configured') ? (
          <Notice
            tone="bad"
            live
            actions={
              <Button size="sm" onClick={() => resetTo({ configured: true, authenticated: false })}>
                Go to sign in
              </Button>
            }
          >
            {errorMessage(error)}
          </Notice>
        ) : (
          error &&
          !wrongToken &&
          !hasCode(error, 'too_many_attempts') && (
            <Notice tone="bad" live>
              {errorMessage(error)}
            </Notice>
          )
        )}
        <Button type="submit" variant="primary" busy={isPending} disabled={wait > 0} className="w-full">
          Set password and sign in
        </Button>
      </form>
    </AuthLayout>
  );
}
