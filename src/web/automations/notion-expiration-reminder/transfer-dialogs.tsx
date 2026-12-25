import { useMutation } from '@tanstack/react-query';
import {
  buildTask,
  type EvaluatedEntry,
  type NerRunInput,
  type TransferRecord,
  type UnresolvedTransfer,
} from '../../../shared/automations/notion-expiration-reminder';
import type { AutomationDetail } from '../../../shared/api';
import { formatDayMonthYear, type LocalDate } from '../../../shared/time';
import { api, verifyAfter } from '../../api/client';
import { keys, queryClient } from '../../api/queries';
import { useNow } from '../../lib/hooks';
import { isActive, useRunTracker } from '../../shell/run-tracker';
import { Button, ExternalLink } from '../../ui/button';
import { Dialog } from '../../ui/dialog';
import { ErrorNotice, Notice } from '../../ui/feedback';
import { DateTime, Until } from '../../ui/time';
import { useToast } from '../../ui/toast';
import { TaskDetails } from './preview';
import { describeReset } from './entries';
import { storeTransfer } from './queries';

/** Creates the task of one entry right away, whatever its transfer date is. */
export function TransferDialog({
  automation,
  entry,
  today,
  onClose,
}: {
  automation: AutomationDetail;
  entry: EvaluatedEntry & { expiresOn: LocalDate };
  today: LocalDate;
  onClose: () => void;
}) {
  const tracker = useRunTracker();
  const retry = entry.status === 'failed';
  const running = isActive(automation.lastRun);
  const start = useMutation({
    mutationFn: () => api.startRun(automation.id, { pageIds: [entry.pageId] } satisfies NerRunInput),
    onSuccess: (result) => {
      onClose();
      tracker.started(result);
    },
  });
  return (
    <Dialog
      title={retry ? 'Retry this transfer' : 'Transfer now'}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            data-autofocus
            disabled={running}
            busy={start.isPending}
            onClick={() => start.mutate()}
          >
            Create task
          </Button>
        </>
      }
    >
      {retry && entry.transfer?.error && (
        <Notice tone="bad" title="The last attempt failed" className="mb-3">
          {entry.transfer.error}
        </Notice>
      )}
      <p className="mb-2">This creates one task in TickTick:</p>
      <div className="rounded-md border bg-panel px-3 py-2">
        <TaskDetails task={buildTask(entry, entry.expiresOn, today)} />
      </div>
      {entry.transferOn !== null && entry.transferOn > today && (
        <p className="mt-2 text-muted">
          It would otherwise be created on {formatDayMonthYear(entry.transferOn)}. It is not created a second time then.
        </p>
      )}
      {running && (
        <Notice tone="info" live className="mt-3">
          A run is in progress. Wait until it has finished.
        </Notice>
      )}
      {start.isError && <ErrorNotice error={start.error} title="The transfer was not started" className="mt-3" />}
    </Dialog>
  );
}

/** Makes the app forget a finished transfer. Creates nothing by itself. */
export function ResetDialog({
  automation,
  entry,
  next,
  onClose,
}: {
  automation: AutomationDetail;
  entry: EvaluatedEntry & { expiresOn: LocalDate };
  /** The entry as it will be without its transfer. */
  next: EvaluatedEntry;
  onClose: () => void;
}) {
  const { pageId, expiresOn, transfer } = entry;
  const title = entry.title || 'Untitled';
  const toast = useToast();
  const reset = useMutation({
    mutationFn: () =>
      api.action<{ transfer: TransferRecord | null }>(automation.id, 'resetTransfer', { pageId, expiresOn }),
    onSuccess: (result) => {
      storeTransfer(automation.id, pageId, expiresOn, result.transfer);
      toast.success(`${title} was reset.`);
      onClose();
    },
  });
  return (
    <Dialog
      title="Reset this transfer"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" data-autofocus busy={reset.isPending} onClick={() => reset.mutate()}>
            Reset
          </Button>
        </>
      }
    >
      <p className="[overflow-wrap:anywhere]">
        syncal forgets that <strong className="font-medium">{title}</strong> was transferred. This creates nothing now.
      </p>
      <p className="mt-2">
        {describeReset(next)}
        {next.status === 'due' && ' If you do not want that, set “Notify before” to “Disabled” first.'}
      </p>
      <p className="mt-2">
        The task{transfer?.createdOn && ` from ${formatDayMonthYear(transfer.createdOn)}`} stays in TickTick. Delete it
        there if you do not need it anymore.
      </p>
      {reset.isError && <ErrorNotice error={reset.error} title="The transfer was not reset" className="mt-3" />}
    </Dialog>
  );
}

/** Lets the user settle a transfer whose outcome is unknown, once the original request cannot be in flight anymore. */
export function ResolveDialog({
  automation,
  unresolved,
  onClose,
}: {
  automation: AutomationDetail;
  unresolved: UnresolvedTransfer;
  onClose: () => void;
}) {
  const { pageId, expiresOn, title, url, transfer } = unresolved;
  const now = useNow();
  const toast = useToast();
  const resolve = useMutation({
    mutationFn: (resolution: 'transferred' | 'retry') =>
      api.action<{ transfer: TransferRecord | null }>(automation.id, 'resolveTransfer', { pageId, expiresOn, resolution }),
    onSuccess: (result, resolution) => {
      storeTransfer(automation.id, pageId, expiresOn, result.transfer);
      void queryClient.invalidateQueries({ queryKey: keys.automation(automation.id) });
      void queryClient.invalidateQueries({ queryKey: keys.automations });
      toast.success(
        resolution === 'transferred'
          ? `${title} is marked as transferred.`
          : `The next run creates the task for ${title} again.`,
      );
      onClose();
    },
  });

  const decideFrom = verifyAfter(resolve.error) ?? transfer.verifyAfter ?? 0;
  const waiting = now < decideFrom;
  const planned = [automation.followUpAt, automation.nextRunAt].filter((at) => at !== null);
  const nextCheck = planned.length > 0 ? Math.min(...planned) : null;

  return (
    <Dialog
      title="Unconfirmed transfer"
      onClose={onClose}
      footer={
        <>
          <Button
            disabled={waiting}
            busy={resolve.isPending && resolve.variables === 'transferred'}
            onClick={() => resolve.mutate('transferred')}
          >
            The task exists
          </Button>
          <Button
            disabled={waiting}
            busy={resolve.isPending && resolve.variables === 'retry'}
            onClick={() => resolve.mutate('retry')}
          >
            Create it again
          </Button>
        </>
      }
    >
      <p>
        TickTick was asked to create this task on <DateTime at={transfer.at} />, but gave no clear answer. The task may or
        may not exist.
      </p>
      <dl className="my-3 grid grid-cols-[7rem_minmax(0,1fr)] gap-y-1 rounded-md border bg-panel px-3 py-2 [overflow-wrap:anywhere]">
        <dt className="text-muted">Notion entry</dt>
        <dd>
          <ExternalLink href={url}>{title || 'Untitled'}</ExternalLink>
        </dd>
        <dt className="text-muted">Expires</dt>
        <dd>{formatDayMonthYear(expiresOn)}</dd>
      </dl>
      <h3 className="font-medium">Automatic check</h3>
      <p>
        {nextCheck !== null ? (
          <>
            The run on <DateTime at={nextCheck} /> (<Until at={nextCheck} />) looks for the task in TickTick. It creates
            the task only if it is missing.
          </>
        ) : (
          'The next run looks for the task in TickTick. It creates the task only if it is missing. No run is planned, so start one with “Run now”.'
        )}
      </p>
      <h3 className="mt-3 font-medium">Decide yourself</h3>
      <p>
        Look for the task in TickTick, also among completed tasks. Choose “The task exists” if you find it. Otherwise,
        choose “Create it again” and the next run creates it.
      </p>
      {waiting && (
        <Notice tone="info" className="mt-3">
          The original request could still arrive. You can decide from <DateTime at={decideFrom} /> on (
          <Until at={decideFrom} />
          ).
        </Notice>
      )}
      {resolve.isError && !waiting && (
        <ErrorNotice error={resolve.error} title="The transfer was not changed" className="mt-3" />
      )}
    </Dialog>
  );
}
