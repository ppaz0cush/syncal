import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import {
  authorizationRequestSchema,
  type AuthorizationAnswer,
  type AuthorizationPreview,
  type AuthorizationRequest,
} from '../../shared/api';
import { api, errorMessage } from '../api/client';
import { Button, ButtonLink } from '../ui/button';
import { ErrorNotice, Notice, Skeleton } from '../ui/feedback';
import { Checkbox } from '../ui/field';
import { APP_NAME } from '../ui/page';

/** An app sends the user here to ask for access. The sign-in page replaces this one when it is needed. */
export function AuthorizePage() {
  const [params] = useSearchParams();
  const request: AuthorizationRequest = Object.fromEntries(
    Object.keys(authorizationRequestSchema.shape).flatMap((name) => {
      const value = params.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );
  const preview = useQuery({
    queryKey: ['authorization', request],
    queryFn: ({ signal }) => api.previewAuthorization(request, signal),
    staleTime: Infinity,
  });

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col px-4 pt-[14dvh] pb-10">
      <title>{`Allow access · ${APP_NAME}`}</title>
      <p className="flex items-center gap-2 font-semibold">
        <img src="/favicon.svg" alt="" width={20} height={20} />
        {APP_NAME}
      </p>
      {preview.data?.kind === 'question' ? (
        <Question request={request} {...preview.data} />
      ) : preview.data ? (
        <Problem title="The app asked for something that is not possible">
          <p>{preview.data.message}.</p>
          <a className={linkButton} href={preview.data.redirectTo} rel="noreferrer">
            Return to {placeOf(preview.data.app.redirectHost)}
          </a>
        </Problem>
      ) : preview.isError ? (
        <Problem title="The access cannot be allowed">
          <p>{errorMessage(preview.error)}</p>
          <div className="mt-3 flex gap-2">
            <Button onClick={() => void preview.refetch()} busy={preview.isFetching}>
              Try again
            </Button>
            <ButtonLink to="/apps">Go to {APP_NAME}</ButtonLink>
          </div>
        </Problem>
      ) : (
        <div role="status" aria-label="Loading" className="mt-6 space-y-3">
          <Skeleton className="h-5 w-64" />
          <Skeleton className="w-full" />
          <Skeleton className="w-4/5" />
        </div>
      )}
    </main>
  );
}

const linkButton =
  'mt-3 inline-flex h-8 items-center rounded-md border bg-raised px-3 font-medium hover:bg-hover touch:h-10';

const isOwnComputer = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
/** A scheme such as "cursor:" instead of a host. The program that opens such links gets the answer. */
const isScheme = (host: string) => host.endsWith(':');
const placeOf = (host: string) => (isOwnComputer(host) || isScheme(host) ? 'the app on this computer' : host);

function describeDestination(host: string): string {
  if (isScheme(host)) return `The program on this computer that opens ${host} links`;
  return isOwnComputer(host) ? `This computer (${host})` : host;
}

const SETTLE_MS = 1000;

/**
 * False until the page has been in front for a moment. Another site could otherwise put it under the mouse between the two
 * clicks of a double click.
 */
function useSettled(): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    let timer: number | undefined;
    const restart = () => {
      window.clearTimeout(timer);
      setSettled(false);
      if (document.visibilityState === 'visible' && document.hasFocus()) {
        timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
      }
    };
    restart();
    window.addEventListener('focus', restart);
    window.addEventListener('blur', restart);
    document.addEventListener('visibilitychange', restart);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', restart);
      window.removeEventListener('blur', restart);
      document.removeEventListener('visibilitychange', restart);
    };
  }, []);
  return settled;
}

function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <h1 className="mt-6 text-lg font-semibold">{title}</h1>
      <div className="mt-2">{children}</div>
    </>
  );
}

function Question({
  request,
  app,
  server,
  write,
}: { request: AuthorizationRequest } & Extract<AuthorizationPreview, { kind: 'question' }>) {
  const [allowWrite, setAllowWrite] = useState(false);
  const settled = useSettled();
  const decide = useMutation({
    mutationFn: (allow: boolean) => api.decideAuthorization({ request, allow, allowWrite }),
    onSuccess: ({ redirectTo }) => window.location.assign(redirectTo),
  });
  const name = app.name ?? app.verifiedHost ?? 'An unnamed app';
  if (decide.data)
    return <Finished answer={decide.data} allowed={decide.variables} place={placeOf(app.redirectHost)} />;

  return (
    <>
      <h1 className="mt-6 text-lg font-semibold [overflow-wrap:anywhere]">
        Allow {name} to use {server.name}?
      </h1>
      <p className="mt-1 text-muted">{server.description}</p>
      <dl className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 border-y py-3 [overflow-wrap:anywhere]">
        <dt className="text-muted">App</dt>
        <dd>{app.verifiedHost ?? `${name} (not verified)`}</dd>
        <dt className="text-muted">Answer goes to</dt>
        <dd>{describeDestination(app.redirectHost)}</dd>
      </dl>
      {write ? (
        <div className="mt-4">
          <Checkbox
            label="Also allow changes"
            checked={allowWrite}
            onChange={(event) => setAllowWrite(event.target.checked)}
          />
          <p className="pl-5.5 text-muted">Without this, the app can only read.</p>
        </div>
      ) : (
        <p className="mt-4">The app can only read.</p>
      )}
      <Notice tone="warn" className="mt-4">
        Allow this only if you have just connected {APP_NAME} in the app yourself.
      </Notice>
      {decide.isError && <ErrorNotice error={decide.error} className="mt-4" />}
      <div className="mt-5 flex gap-2">
        <Button
          variant="primary"
          disabled={!settled}
          busy={decide.isPending && decide.variables}
          onClick={() => decide.mutate(true)}
        >
          Allow
        </Button>
        <Button busy={decide.isPending && !decide.variables} onClick={() => decide.mutate(false)}>
          Do not allow
        </Button>
      </div>
    </>
  );
}

/** Usually visible for a moment only. A browser can refuse to open a desktop app by itself, so there is a link too. */
function Finished({ answer, allowed, place }: { answer: AuthorizationAnswer; allowed: boolean; place: string }) {
  return (
    <Problem title={allowed ? 'Access allowed' : 'Access not allowed'}>
      <p role="status">You can close this page when the app continues.</p>
      <a className={linkButton} href={answer.redirectTo} rel="noreferrer">
        Return to {place}
      </a>
    </Problem>
  );
}
