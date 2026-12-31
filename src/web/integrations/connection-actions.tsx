import { useMutation } from '@tanstack/react-query';
import type { ConnectionInfo, IntegrationInfo } from '../../shared/api';
import { api, dependentAutomations, hasCode } from '../api/client';
import { storeConnection } from '../api/queries';
import { Button, Spinner, TextLink } from '../ui/button';
import { Dialog } from '../ui/dialog';
import { ErrorNotice, Notice } from '../ui/feedback';
import { CheckResults } from './checks';

export function DeleteDialog({
  connection,
  integration,
  showsUsage,
  onDeleted,
  onClose,
}: {
  connection: ConnectionInfo;
  integration: IntegrationInfo;
  /** The Usage page reads this account. */
  showsUsage: boolean;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const remove = useMutation({ mutationFn: () => api.deleteConnection(connection.id), onSuccess: onDeleted });
  const refused = hasCode(remove.error, 'connection_in_use');
  const users = refused ? dependentAutomations(remove.error) : connection.usedBy;

  if (refused || users.length > 0) {
    return (
      <Dialog title={`${connection.name} is in use`} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
        <p>This connection cannot be deleted while an automation uses it. Choose another connection first in:</p>
        <ul className="mt-2 list-disc pl-5">
          {users.map((user) => (
            <li key={user.automationId}>
              <TextLink to={`/automations/${encodeURIComponent(user.automationId)}`}>{user.name}</TextLink>
            </li>
          ))}
        </ul>
      </Dialog>
    );
  }
  return (
    <Dialog
      title={`Delete ${connection.name}?`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={remove.isPending} onClick={() => remove.mutate()}>
            Delete connection
          </Button>
        </>
      }
    >
      <p>
        The stored credentials are deleted from this app and cannot be restored. Nothing changes in your{' '}
        {integration.name} account.
        {showsUsage && ' The Usage page will no longer show this account.'}
      </p>
      {remove.isError && <ErrorNotice error={remove.error} title="The connection was not deleted" className="mt-3" />}
    </Dialog>
  );
}

export function DiagnosticsDialog({
  connection,
  integration,
  onClose,
}: {
  connection: ConnectionInfo;
  integration: IntegrationInfo;
  onClose: () => void;
}) {
  const { label, description } = integration.diagnostics!;
  const run = useMutation({
    mutationFn: () => api.runDiagnostics(connection.id),
    onSuccess: (response) => storeConnection(response.connection),
  });
  return (
    <Dialog
      title={label}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{run.data ? 'Close' : 'Cancel'}</Button>
          <Button variant="primary" busy={run.isPending} onClick={() => run.mutate()}>
            {run.data || run.isError ? 'Run again' : 'Run the check'}
          </Button>
        </>
      }
    >
      <p>{description}</p>
      <Notice tone="warn" className="mt-3">
        This writes to your real {integration.name} account through the connection “{connection.name}”.
      </Notice>
      <div aria-live="polite" className="mt-3">
        {run.isPending ? (
          <p className="flex items-center gap-2 text-muted">
            <Spinner /> Running the check. This can take a while.
          </p>
        ) : run.isError ? (
          <ErrorNotice error={run.error} title="The check could not be completed" />
        ) : (
          run.data && <CheckResults result={run.data.result} />
        )}
      </div>
    </Dialog>
  );
}
