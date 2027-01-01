import { useMutation, useQuery } from '@tanstack/react-query';
import { Suspense } from 'react';
import type { ConnectedApp, McpServerInfo } from '../../shared/api';
import { api } from '../api/client';
import { appsQuery, keys, mcpServersQuery, queryClient } from '../api/queries';
import { plural } from '../lib/format';
import { Button } from '../ui/button';
import { Empty, LoadError, Skeleton, SkeletonRows } from '../ui/feedback';
import { Page } from '../ui/page';
import { Ago, DateTime } from '../ui/time';
import { useToast } from '../ui/toast';
import { Copyable } from './copyable';
import { accounts } from './servers/registry';
import { SetupGuide } from './setup-guide';

export function AppsPage() {
  const servers = useQuery(mcpServersQuery);
  return (
    <Page
      title="Apps"
      description="AI apps such as Claude, ChatGPT or Copilot can work with your accounts through MCP."
    >
      {servers.data ? (
        <div className="space-y-8">
          {servers.data.map((server) => (
            <ServerSection key={server.id} server={server} />
          ))}
          <ConnectedApps />
        </div>
      ) : servers.isError ? (
        <LoadError
          error={servers.error}
          what="The MCP servers"
          onRetry={() => void servers.refetch()}
          busy={servers.isFetching}
        />
      ) : (
        <SkeletonRows rows={3} className="h-14" label="Loading the MCP servers" />
      )}
    </Page>
  );
}

function ServerSection({ server }: { server: McpServerInfo }) {
  const Account = accounts[server.id];
  const headingId = `server-${server.id}`;
  return (
    <section aria-labelledby={headingId} className="max-w-3xl">
      <h2 id={headingId} className="font-semibold">
        {server.name}
      </h2>
      <p className="text-muted">
        {server.description} {plural(server.readTools, 'tool')} to read, {server.writeTools} to change things.
      </p>
      {Account && (
        <div className="mt-4">
          <h3 className="mb-2 font-medium">1. Your {server.name} account</h3>
          <Suspense fallback={<Skeleton className="w-56" />}>
            <Account />
          </Suspense>
        </div>
      )}
      <div className="mt-5 border-t pt-4">
        <h3 className="mb-2 font-medium">{Account ? '2. Connect an AI app' : 'Connect an AI app'}</h3>
        <p>Every app needs this address:</p>
        <Copyable label="Address" text={server.url} />
        <SetupGuide server={server} />
      </div>
    </section>
  );
}

function ConnectedApps() {
  const toast = useToast();
  const apps = useQuery(appsQuery);
  const refresh = () => queryClient.invalidateQueries({ queryKey: keys.apps });
  const disconnect = useMutation({
    mutationFn: (app: ConnectedApp) => api.disconnectApp(app.id),
    onSuccess: async (_, app) => {
      await refresh();
      toast.success(`${nameOf(app)} disconnected.`);
    },
    onError: async (error) => {
      toast.failure('Disconnecting the app', error);
      await refresh();
    },
  });
  const disconnectAll = useMutation({
    mutationFn: api.disconnectAllApps,
    onSuccess: async () => {
      await refresh();
      toast.success('All apps disconnected.');
    },
    onError: (error) => toast.failure('Disconnecting the apps', error),
  });

  return (
    <section aria-labelledby="connected-apps" className="max-w-3xl">
      <h2 id="connected-apps" className="font-semibold">
        Connected apps
      </h2>
      {!apps.data ? (
        apps.isError ? (
          <LoadError
            error={apps.error}
            what="The connected apps"
            onRetry={() => void apps.refetch()}
            busy={apps.isFetching}
          />
        ) : (
          <SkeletonRows rows={2} className="h-14" label="Loading the connected apps" />
        )
      ) : apps.data.length === 0 ? (
        <Empty title="No apps yet">Apps that you allow to use your accounts appear here.</Empty>
      ) : (
        <>
          <ul className="mt-2 border-t">
            {apps.data.map((app) => (
              <AppRow
                key={app.id}
                app={app}
                busy={disconnect.isPending && disconnect.variables.id === app.id}
                onDisconnect={() => disconnect.mutate(app)}
              />
            ))}
          </ul>
          {apps.data.length > 1 && (
            <Button className="mt-3" busy={disconnectAll.isPending} onClick={() => disconnectAll.mutate()}>
              Disconnect all apps
            </Button>
          )}
        </>
      )}
    </section>
  );
}

const nameOf = (app: ConnectedApp) => app.name ?? app.host;

function AppRow({ app, busy, onDisconnect }: { app: ConnectedApp; busy: boolean; onDisconnect: () => void }) {
  const access = app.access.map(({ name, write }) => `${name}: ${write ? 'read and change' : 'read only'}`);
  return (
    <li className="flex items-center justify-between gap-4 border-b py-2">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p>
          <span className="font-medium">{nameOf(app)}</span>
          {app.name && <span className="text-muted"> · {app.host}</span>}
        </p>
        <p className="text-muted">
          {access.join(' · ')} · connected <DateTime at={app.connectedAt} />
          {app.lastUsedAt ? (
            <>
              , used <Ago at={app.lastUsedAt} />
            </>
          ) : (
            ', not used yet'
          )}
        </p>
      </div>
      <Button size="sm" busy={busy} aria-label={`Disconnect ${nameOf(app)}`} onClick={onDisconnect}>
        Disconnect
      </Button>
    </li>
  );
}
