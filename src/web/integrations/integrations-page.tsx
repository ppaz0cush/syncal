import { useMutation, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { ConnectionInfo, ConnectionTestResult, IntegrationInfo } from '../../shared/api';
import { api } from '../api/client';
import { connectionsQuery, integrationsQuery, refreshConnections, storeConnection } from '../api/queries';
import { useWideLayout } from '../lib/hooks';
import { Button, IconButton, TextLink } from '../ui/button';
import { Empty, ErrorNotice, LoadError, SkeletonRows } from '../ui/feedback';
import { Page } from '../ui/page';
import { connectionLooks, Status } from '../ui/status';
import { DateTime } from '../ui/time';
import { useToast } from '../ui/toast';
import { findUsageSource } from '../usage/summary';
import { CheckResults } from './checks';
import { DeleteDialog, DiagnosticsDialog } from './connection-actions';
import { ConnectionDialog } from './connection-dialog';

type OpenDialog = { kind: 'edit' | 'delete' | 'diagnostics'; connectionId: string };
type TestState = { busy: true } | { busy: false; result: ConnectionTestResult } | { busy: false; error: unknown };

interface RowActions {
  test: (connectionId: string) => void;
  hideTest: (connectionId: string) => void;
  open: (dialog: OpenDialog) => void;
}

export function IntegrationsPage() {
  const integrations = useQuery(integrationsQuery);
  const connections = useQuery(connectionsQuery);
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const setTest = (id: string, state: TestState) => setTests((all) => ({ ...all, [id]: state }));

  const test = useMutation({
    mutationFn: api.testConnection,
    onMutate: (id) => setTest(id, { busy: true }),
    onSuccess: ({ connection, result }) => {
      setTest(connection.id, { busy: false, result });
      storeConnection(connection);
    },
    onError: (error, id) => setTest(id, { busy: false, error }),
  });
  const actions: RowActions = {
    test: (id) => test.mutate(id),
    hideTest: (id) => setTests((all) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== id))),
    open: setDialog,
  };

  const failed = integrations.isError && !integrations.data ? integrations : connections;
  if (!integrations.data || !connections.data) {
    return (
      <Page title="Integrations">
        {failed.isError ? (
          <LoadError
            error={failed.error}
            what="The integrations"
            onRetry={() => void Promise.all([integrations.refetch(), connections.refetch()])}
            busy={integrations.isFetching || connections.isFetching}
          />
        ) : (
          <SkeletonRows rows={3} className="h-14" before="h-19" label="Loading the integrations" />
        )}
      </Page>
    );
  }

  const adding = integrations.data.find((integration) => integration.id === params.get('add'));
  const closeAdding = () => setParams({}, { replace: true, preventScrollReset: true });
  const target = dialog && connections.data.find((connection) => connection.id === dialog.connectionId);
  const targetIntegration = target && integrations.data.find((integration) => integration.id === target.integration);
  const namesOf = (integration: IntegrationInfo) =>
    connections.data.filter((connection) => connection.integration === integration.id).map(({ name }) => name);

  const usageConnectionId = findUsageSource(integrations.data, connections.data)?.connection?.id;

  const saved = (connection: ConnectionInfo, credentialsChanged: boolean) => {
    storeConnection(connection);
    if (credentialsChanged) test.mutate(connection.id);
    else toast.success(`${connection.name} saved.`);
  };

  return (
    <Page title="Integrations">
      {integrations.data.length === 0 && (
        <Empty title="No integrations">This version of the app connects to no external service.</Empty>
      )}
      <div className="space-y-8">
        {integrations.data.map((integration) => (
          <IntegrationSection
            key={integration.id}
            integration={integration}
            connections={connections.data.filter((connection) => connection.integration === integration.id)}
            usageConnectionId={usageConnectionId}
            tests={tests}
            actions={actions}
            onAdd={() => setParams({ add: integration.id }, { replace: true, preventScrollReset: true })}
          />
        ))}
      </div>

      {adding && (
        <ConnectionDialog
          integration={adding}
          connection={null}
          takenNames={namesOf(adding)}
          onSaved={(connection, changed) => {
            closeAdding();
            saved(connection, changed);
          }}
          onClose={closeAdding}
        />
      )}
      {target && targetIntegration && dialog.kind === 'edit' && (
        <ConnectionDialog
          integration={targetIntegration}
          connection={target}
          takenNames={namesOf(targetIntegration)}
          onSaved={(connection, changed) => {
            setDialog(null);
            saved(connection, changed);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {target && targetIntegration && dialog.kind === 'delete' && (
        <DeleteDialog
          integration={targetIntegration}
          connection={target}
          showsUsage={target.id === usageConnectionId}
          onDeleted={() => {
            setDialog(null);
            refreshConnections();
            toast.success(`${target.name} deleted.`);
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {target && targetIntegration?.diagnostics && dialog.kind === 'diagnostics' && (
        <DiagnosticsDialog integration={targetIntegration} connection={target} onClose={() => setDialog(null)} />
      )}
    </Page>
  );
}

function IntegrationSection({
  integration,
  connections,
  usageConnectionId,
  tests,
  actions,
  onAdd,
}: {
  integration: IntegrationInfo;
  connections: ConnectionInfo[];
  usageConnectionId: string | undefined;
  tests: Record<string, TestState>;
  actions: RowActions;
  onAdd: () => void;
}) {
  const wide = useWideLayout();
  const headingId = `integration-${integration.id}`;
  return (
    <section aria-labelledby={headingId}>
      <div className="mb-2 flex items-start justify-between gap-4">
        <div>
          <h2 id={headingId} className="text-base font-semibold">
            {integration.name}
          </h2>
          <p className="text-muted">{integration.description}</p>
        </div>
        <Button onClick={onAdd} aria-label={`Add connection to ${integration.name}`}>
          Add connection
        </Button>
      </div>
      {connections.length === 0 ? (
        <p className="border-y px-3 py-3 text-muted">
          No connection yet. Add one to{' '}
          {integration.hasUsage
            ? `see how much of the free limits of ${integration.name} is used.`
            : `use ${integration.name} in an automation.`}
        </p>
      ) : wide ? (
        <table className="w-full border-collapse border-t">
          <thead className="border-b text-xs text-muted">
            <tr className="h-8">
              <th scope="col" className="px-3">
                Connection
              </th>
              <th scope="col" className="w-44 px-3">
                Status
              </th>
              <th scope="col" className="w-36 px-3">
                Last check
              </th>
              <th scope="col" className="w-44 px-3 xl:w-56">
                Used by
              </th>
              <th scope="col" className="w-px px-3 text-right xl:w-72">
                Actions
              </th>
            </tr>
          </thead>
          {connections.map((connection) => (
            <tbody key={connection.id} className="border-b align-top">
              <tr>
                <td className="px-3 py-2">
                  <Identity connection={connection} />
                </td>
                <td className="px-3 py-2">
                  <ConnectionStatusText connection={connection} />
                </td>
                <td className="px-3 py-2">
                  <LastCheck connection={connection} />
                </td>
                <td className="px-3 py-2">
                  <UsedBy connection={connection} showsUsage={connection.id === usageConnectionId} />
                </td>
                <td className="px-2 py-1">
                  <Actions connection={connection} integration={integration} tests={tests} actions={actions} />
                </td>
              </tr>
              <TestResult
                connection={connection}
                state={tests[connection.id]}
                actions={actions}
                render={(result) => (
                  <tr>
                    <td colSpan={5} className="px-3 pb-3">
                      {result}
                    </td>
                  </tr>
                )}
              />
            </tbody>
          ))}
        </table>
      ) : (
        <ul className="border-t">
          {connections.map((connection) => (
            <li key={connection.id} className="border-b py-3">
              <Identity connection={connection} />
              <ConnectionStatusText connection={connection} />
              <dl className="mt-1 grid grid-cols-[5.5rem_minmax(0,1fr)] gap-y-1">
                <dt className="text-muted">Last check</dt>
                <dd>
                  <LastCheck connection={connection} />
                </dd>
                <dt className="text-muted">Used by</dt>
                <dd>
                  <UsedBy connection={connection} showsUsage={connection.id === usageConnectionId} />
                </dd>
              </dl>
              <Actions connection={connection} integration={integration} tests={tests} actions={actions} />
              <TestResult
                connection={connection}
                state={tests[connection.id]}
                actions={actions}
                render={(result) => <div className="mt-2">{result}</div>}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Identity({ connection }: { connection: ConnectionInfo }) {
  return (
    <div className="[overflow-wrap:anywhere]">
      <p className="font-medium">{connection.name}</p>
      {connection.accountLabel && <p className="text-muted">{connection.accountLabel}</p>}
    </div>
  );
}

function ConnectionStatusText({ connection: { status, statusMessage } }: { connection: ConnectionInfo }) {
  return (
    <>
      <Status look={connectionLooks[status]} />
      {statusMessage && status !== 'ok' && <p className="text-muted">{statusMessage}</p>}
    </>
  );
}

function LastCheck({ connection: { lastCheckedAt } }: { connection: ConnectionInfo }) {
  return lastCheckedAt === null ? <span className="text-muted">Never</span> : <DateTime at={lastCheckedAt} />;
}

function UsedBy({ connection: { usedBy }, showsUsage }: { connection: ConnectionInfo; showsUsage: boolean }) {
  if (usedBy.length === 0 && !showsUsage) return <span className="text-muted">Not used</span>;
  return (
    <ul>
      {showsUsage && (
        <li>
          <TextLink to="/usage">Usage page</TextLink>
        </li>
      )}
      {usedBy.map((user) => (
        <li key={user.automationId}>
          <TextLink to={`/automations/${encodeURIComponent(user.automationId)}`}>{user.name}</TextLink>
        </li>
      ))}
    </ul>
  );
}

function Actions({
  connection,
  integration,
  tests,
  actions,
}: {
  connection: ConnectionInfo;
  integration: IntegrationInfo;
  tests: Record<string, TestState>;
  actions: RowActions;
}) {
  const { id, name } = connection;
  return (
    <div className="flex flex-wrap gap-1 max-md:mt-2 max-md:-ml-3 md:flex-nowrap md:justify-end">
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Test ${name}`}
        busy={tests[id]?.busy ?? false}
        onClick={() => actions.test(id)}
      >
        Test
      </Button>
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Edit ${name}`}
        onClick={() => actions.open({ kind: 'edit', connectionId: id })}
      >
        Edit
      </Button>
      {integration.diagnostics && (
        <Button
          size="sm"
          variant="ghost"
          title={integration.diagnostics.label}
          aria-label={`Diagnostics for ${name}`}
          onClick={() => actions.open({ kind: 'diagnostics', connectionId: id })}
        >
          Diagnostics
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Delete ${name}`}
        onClick={() => actions.open({ kind: 'delete', connectionId: id })}
      >
        Delete
      </Button>
    </div>
  );
}

function TestResult({
  connection,
  state,
  actions,
  render,
}: {
  connection: ConnectionInfo;
  state: TestState | undefined;
  actions: RowActions;
  render: (result: ReactNode) => ReactNode;
}) {
  if (!state || state.busy) return null;
  if ('error' in state) return render(<ErrorNotice error={state.error} title="The test could not be completed" />);
  return render(
    <div role="status" className="flex items-start gap-2 rounded-md border bg-panel py-2 pr-1.5 pl-3">
      <div className="min-w-0 flex-1">
        <CheckResults result={state.result} />
      </div>
      <IconButton
        icon={X}
        label={`Hide the test result of ${connection.name}`}
        onClick={() => actions.hideTest(connection.id)}
      />
    </div>,
  );
}
