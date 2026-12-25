import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  MAX_TRANSFERS_PER_RUN,
  type EntryStatus,
  type NerConfig,
  type NerPreview,
  type PlannedTask,
} from '../../../shared/automations/notion-expiration-reminder';
import { nextRunAfter } from '../../../shared/schedule';
import { formatDayMonthYear } from '../../../shared/time';
import { formatDateTime, formatUntil, plural } from '../../lib/format';
import { useNow, useTimeZone } from '../../lib/hooks';
import { Button, ExternalLink } from '../../ui/button';
import { Dialog } from '../../ui/dialog';
import { ErrorNotice, LoadError, Notice, SkeletonRows } from '../../ui/feedback';
import { Status } from '../../ui/status';
import type { ConfirmStartProps } from '../registry';
import { countPlannedTasks } from './entries';
import { entryLooks } from './looks';
import { previewQuery } from './queries';

const MAX_LISTED = 200;

/** Shows what a run would do with the saved configuration, or with a draft of it. */
export function PreviewDialog({
  automationId,
  draft,
  onClose,
}: {
  automationId: string;
  draft?: NerConfig;
  onClose: () => void;
}) {
  const preview = useQuery(previewQuery(automationId, draft));
  return (
    <Dialog
      title={draft ? 'Preview with your changes' : 'Preview of the next run'}
      size="lg"
      onClose={onClose}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      <Notice tone="info" className="mb-3">
        This is only a preview. Nothing is created or changed{draft && ', and your changes are not saved yet'}.
      </Notice>
      <PreviewContent
        preview={preview}
        lead={(count) =>
          count === 0 ? 'The next run would create no tasks' : `The next run would create ${plural(count, 'task')}`
        }
      />
    </Dialog>
  );
}

/** Asks before enabling, and before a manual run that would create tasks. */
export function ConfirmStart({ automation, action, busy, error, onConfirm, onClose }: ConfirmStartProps) {
  const timeZone = useTimeZone();
  const now = useNow();
  const preview = useQuery(previewQuery(automation.id));
  const count = preview.data ? countPlannedTasks(preview.data) : null;
  const nothingToAsk = action === 'run' && count === 0;
  const started = useRef(false);

  useEffect(() => {
    if (!nothingToAsk || started.current) return;
    started.current = true;
    onClose();
    onConfirm();
  }, [nothingToAsk, onClose, onConfirm]);

  if (action === 'run' && (preview.isPending || nothingToAsk)) return null;

  const next = nextRunAfter(automation.schedule, now, timeZone);
  const enable = action === 'enable';
  return (
    <Dialog
      title={`${enable ? 'Enable' : 'Run'} ${automation.name}`}
      size="lg"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={count === null} busy={busy} onClick={onConfirm} data-autofocus>
            {enable ? 'Enable' : `Create ${plural(count ?? 0, 'task')}`}
          </Button>
        </>
      }
    >
      {error != null && (
        <ErrorNotice
          error={error}
          title={enable ? 'The automation was not enabled' : 'The run was not started'}
          className="mb-3"
        />
      )}
      <PreviewContent
        preview={preview}
        lead={(tasks) =>
          enable
            ? `The first run will create ${tasks === 0 ? 'no tasks' : plural(tasks, 'task')}`
            : `This run will create ${plural(tasks, 'task')}`
        }
        note={
          enable &&
          (next === null
            ? 'Its schedule is “only by hand”, so nothing happens until you start a run.'
            : `It starts on ${formatDateTime(next, timeZone)}, ${formatUntil(next, now)}. Nothing is created before that.`)
        }
      />
    </Dialog>
  );
}

function PreviewContent({
  preview,
  lead,
  note,
}: {
  preview: UseQueryResult<NerPreview>;
  lead: (count: number) => string;
  note?: ReactNode;
}) {
  const { data } = preview;
  if (preview.isPending) {
    return (
      <>
        <p className="mb-3 text-muted">Reading your entries from Notion…</p>
        <SkeletonRows rows={4} className="h-12" label="Loading the preview" />
      </>
    );
  }
  if (!data) {
    return (
      <LoadError
        error={preview.error}
        what="The preview"
        onRetry={() => void preview.refetch()}
        busy={preview.isFetching}
      />
    );
  }
  const count = countPlannedTasks(data);
  return (
    <>
      <h3 className="text-base font-semibold">{lead(count)}</h3>
      {note && <p className="text-muted">{note}</p>}
      {count > MAX_TRANSFERS_PER_RUN && (
        <p className="text-muted">
          One run creates at most {MAX_TRANSFERS_PER_RUN} tasks. Follow-up runs create the others shortly after.
        </p>
      )}
      {data.truncated && (
        <Notice tone="warn" className="mt-2">
          The database has more entries than can be loaded here. Only the first{' '}
          {data.entries.length.toLocaleString('en-US')} are part of this preview.
        </Notice>
      )}
      {data.tasks.length > 0 && (
        <ul className="mt-2 border-t">
          {data.tasks.map(({ pageId, task }) => (
            <li key={pageId} className="border-b py-2">
              <TaskDetails task={task} />
            </li>
          ))}
        </ul>
      )}
      {count > data.tasks.length && (
        <p className="mt-2 text-muted">And {plural(count - data.tasks.length, 'more task')}.</p>
      )}
      <Groups preview={data} />
    </>
  );
}

/** Exactly what TickTick receives. */
export function TaskDetails({ task }: { task: PlannedTask }) {
  return (
    <div className="[overflow-wrap:anywhere]">
      <div className="flex flex-wrap justify-between gap-x-4">
        <p className="font-medium">{task.title}</p>
        <p className="shrink-0 text-muted max-md:w-full">Due {formatDayMonthYear(task.dueDate)}</p>
      </div>
      <p className="text-xs whitespace-pre-line text-muted">{task.content}</p>
    </div>
  );
}

interface GroupItem {
  key: string;
  title: string;
  url: string;
  reason: string;
}

const groups: EntryStatus[] = [
  'uncertain',
  'in_progress',
  'failed',
  'pending',
  'transferred',
  'invalid',
  'skipped',
  'disabled',
  'excluded',
];

function Groups({ preview }: { preview: NerPreview }) {
  const planned = new Set(preview.tasks.map((task) => task.pageId));
  const items = new Map<EntryStatus, GroupItem[]>(groups.map((status) => [status, []]));
  const seen = new Set<string>();
  for (const entry of preview.entries) {
    if (planned.has(entry.pageId)) continue;
    seen.add(`${entry.pageId} ${entry.expiresOn}`);
    items.get(entry.status)?.push({ key: entry.pageId, title: entry.title, url: entry.url, reason: entry.reason });
  }
  // Unresolved transfers whose entry was deleted or got another date are not among the entries.
  for (const { pageId, expiresOn, title, url } of preview.unresolved) {
    if (seen.has(`${pageId} ${expiresOn}`)) continue;
    const reason = `Transfer for ${formatDayMonthYear(expiresOn)} is unconfirmed`;
    items.get('uncertain')!.push({ key: `${pageId} ${expiresOn}`, title, url, reason });
  }
  const filled = groups.filter((status) => items.get(status)!.length > 0);
  if (filled.length === 0) return null;
  return (
    <section className="mt-5">
      <h3 className="mb-1 font-semibold">No task in this run</h3>
      <div className="border-t">
        {filled.map((status) => (
          <Group key={status} status={status} items={items.get(status)!} />
        ))}
      </div>
    </section>
  );
}

function Group({ status, items }: { status: EntryStatus; items: GroupItem[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="border-b" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="flex min-h-9 items-center gap-2 hover:bg-hover touch:min-h-10">
        <span aria-hidden className="w-3 text-center text-muted">
          {open ? '−' : '+'}
        </span>
        <Status look={entryLooks[status]} />
        <span className="text-muted">{items.length.toLocaleString('en-US')}</span>
      </summary>
      {open && (
        <ul className="pb-2 pl-5">
          {items.slice(0, MAX_LISTED).map((item) => (
            <li key={item.key} className="flex flex-wrap justify-between gap-x-4 py-0.5 [overflow-wrap:anywhere]">
              <ExternalLink href={item.url}>{item.title || 'Untitled'}</ExternalLink>
              <span className="text-muted">{item.reason}</span>
            </li>
          ))}
          {items.length > MAX_LISTED && (
            <li className="py-0.5 text-muted">And {plural(items.length - MAX_LISTED, 'more entry', 'more entries')}.</li>
          )}
        </ul>
      )}
    </details>
  );
}
