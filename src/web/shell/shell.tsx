import { useMutation, useQuery } from '@tanstack/react-query';
import { Bot, Gauge, History, LogOut, Plug, Settings, Zap, type LucideIcon } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { Link, Outlet, ScrollRestoration, useLocation, useNavigate } from 'react-router';
import { api } from '../api/client';
import { authQuery, resetTo, settingsQuery } from '../api/queries';
import { TimeZoneContext } from '../lib/hooks';
import { cx } from '../ui/cx';
import { LoadError, Skeleton } from '../ui/feedback';
import { APP_NAME } from '../ui/page';
import { ToastProvider, useToast } from '../ui/toast';
import { LoginPage, SetupPage } from './auth-page';
import { RunTrackerProvider } from './run-tracker';

const sections: { to: string; label: string; icon: LucideIcon }[] = [
  { to: '/', label: 'Automations', icon: Zap },
  { to: '/history', label: 'History', icon: History },
  { to: '/integrations', label: 'Integrations', icon: Plug },
  { to: '/apps', label: 'Apps', icon: Bot },
  { to: '/settings', label: 'Settings', icon: Settings },
  { to: '/usage', label: 'Usage', icon: Gauge },
];

/** Root route. The login page replaces the content without changing the address, so signing in continues there. */
export function Root() {
  const auth = useQuery(authQuery);
  if (auth.isPending) return null;
  if (auth.isError) {
    return (
      <main className="mx-auto max-w-lg px-4 pt-[18dvh]">
        <title>{APP_NAME}</title>
        <h1 className="mb-4 text-lg font-semibold">{APP_NAME}</h1>
        <LoadError error={auth.error} what="The app" onRetry={() => void auth.refetch()} busy={auth.isFetching} />
      </main>
    );
  }
  if (!auth.data.configured) return <SetupPage />;
  if (!auth.data.authenticated) return <LoginPage />;
  return (
    <ToastProvider>
      <Outlet />
    </ToastProvider>
  );
}

export function useSignOut() {
  const navigate = useNavigate();
  const toast = useToast();
  return useMutation({
    mutationFn: api.logout,
    onSuccess: async (state) => {
      await navigate('/');
      resetTo(state);
    },
    onError: (error) => toast.failure('Signing out', error),
  });
}

/** 'page' for the page itself, 'true' for pages below it, such as one run in the history. */
function currentSection(to: string, pathname: string): 'page' | 'true' | undefined {
  if (pathname === to) return 'page';
  return pathname.startsWith(to === '/' ? '/automations/' : `${to}/`) ? 'true' : undefined;
}

/** Between phones and wide screens the sidebar is a rail of icons, so that tables have enough room. */
const railLabel = 'max-xl:sr-only';
const sidebarItem = 'flex h-8 w-full items-center gap-2 rounded-md px-2 text-muted hover:bg-hover hover:text-fg touch:h-10';

/** Navigation around every page, except for those that ask a single question. */
export function Shell() {
  return (
    <RunTrackerProvider>
      <Frame />
    </RunTrackerProvider>
  );
}

function Frame() {
  const signOut = useSignOut();
  const { pathname } = useLocation();
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[3.25rem_minmax(0,1fr)] xl:grid-cols-[12.5rem_minmax(0,1fr)]">
      <a
        href="#main"
        className="absolute top-2 left-2 z-50 -translate-y-16 rounded-md border bg-raised px-3 py-2 focus:translate-y-0 focus:shadow-pop"
      >
        Skip to content
      </a>
      <aside className="sticky top-0 hidden h-dvh flex-col border-r bg-panel p-2 lg:flex">
        <p className="flex items-center gap-2 px-2 pt-2 pb-4 text-base font-semibold">
          <img src="/favicon.svg" alt="" width={18} height={18} />
          <span className={railLabel}>{APP_NAME}</span>
        </p>
        <nav aria-label="Main">
          <ul className="space-y-0.5">
            {sections.map(({ to, label, icon: Icon }) => (
              <li key={to}>
                <Link
                  to={to}
                  title={label}
                  aria-current={currentSection(to, pathname)}
                  className={cx(sidebarItem, 'aria-[current]:bg-hover aria-[current]:font-medium aria-[current]:text-fg')}
                >
                  <Icon size={15} aria-hidden className="shrink-0" />
                  <span className={railLabel}>{label}</span>
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <button
          type="button"
          title="Sign out"
          onClick={() => signOut.mutate()}
          className={cx(sidebarItem, 'mt-auto')}
        >
          <LogOut size={15} aria-hidden className="shrink-0" />
          <span className={railLabel}>Sign out</span>
        </button>
      </aside>

      <Content />

      <nav
        aria-label="Main"
        className="fixed inset-x-0 bottom-0 z-30 border-t bg-panel pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        {/* Columns as wide as their labels need: equal ones are too narrow on a 320 px screen. */}
        <ul className="grid grid-cols-[repeat(6,auto)]">
          {sections.map(({ to, label, icon: Icon }) => (
            <li key={to}>
              <Link
                to={to}
                aria-current={currentSection(to, pathname)}
                className="flex h-14 flex-col items-center justify-center gap-0.5 text-xs text-muted -outline-offset-2 aria-[current]:font-medium aria-[current]:text-accent"
              >
                <Icon size={18} aria-hidden />
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}

function Content() {
  const settings = useQuery(settingsQuery);
  const main = useRef<HTMLElement>(null);
  const { pathname } = useLocation();
  const previousPath = useRef(pathname);

  // Moves keyboard and screen-reader users to the new page.
  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    (main.current?.querySelector<HTMLElement>('h1') ?? main.current)?.focus({ preventScroll: true });
  }, [pathname]);

  return (
    <main
      ref={main}
      id="main"
      tabIndex={-1}
      className="min-w-0 pt-[env(safe-area-inset-top)] pb-[calc(3.5rem+env(safe-area-inset-bottom))] lg:pb-0"
    >
      {settings.data ? (
        <TimeZoneContext value={settings.data.timeZone}>
          <Outlet />
          <ScrollRestoration />
        </TimeZoneContext>
      ) : settings.isError ? (
        <div className="p-4 lg:p-6">
          <LoadError
            error={settings.error}
            what="Your settings"
            onRetry={() => void settings.refetch()}
            busy={settings.isFetching}
          />
        </div>
      ) : (
        <div role="status" aria-label="Loading" className="space-y-3 px-4 pt-6 lg:px-6">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="w-80 max-w-full" />
        </div>
      )}
    </main>
  );
}
