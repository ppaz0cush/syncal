import { Link } from 'react-router';
import type { RunInfo, RunTrigger } from '../../shared/api';
import { formatDuration } from '../lib/format';
import { useWideLayout } from '../lib/hooks';
import { runLooks, Status } from '../ui/status';
import { Ago, DateTime } from '../ui/time';

export const triggerLabels: Record<RunTrigger, string> = {
  schedule: 'Scheduled',
  manual: 'Manual',
  retry: 'Retry',
  follow_up: 'Follow-up',
};

export function runDuration(run: RunInfo): string {
  return run.startedAt !== null && run.finishedAt !== null ? formatDuration(run.finishedAt - run.startedAt) : '–';
}

export function runText(run: RunInfo): string {
  return [run.summary, run.error?.message].filter(Boolean).join(' ');
}

export const runPath = (runId: string) => `/history/${encodeURIComponent(runId)}`;

/** `automationName` is omitted where all runs belong to the same automation. */
export function RunsTable({
  runs,
  automationName,
}: {
  runs: RunInfo[];
  automationName?: (automationId: string) => string;
}) {
  const wide = useWideLayout();
  if (!wide) {
    return (
      <ul>
        {runs.map((run) => (
          <li key={run.id} className="relative border-b py-2.5 hover:bg-hover">
            <div className="flex items-baseline justify-between gap-3">
              <Link to={runPath(run.id)} className="font-medium after:absolute after:inset-0">
                <DateTime at={run.startedAt ?? run.queuedAt} />
              </Link>
              <Status look={runLooks[run.status]} />
            </div>
            <p className="text-muted">
              {[automationName?.(run.automationId), triggerLabels[run.trigger], runDuration(run)]
                .filter(Boolean)
                .join(' · ')}
            </p>
            <p className="line-clamp-2">{runText(run)}</p>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <table className="w-full table-fixed border-collapse">
      <thead className="border-b text-xs text-muted">
        <tr className="h-8">
          <th scope="col" className="w-36 px-3">
            Started
          </th>
          {automationName && (
            <th scope="col" className="w-52 px-3">
              Automation
            </th>
          )}
          <th scope="col" className="w-42 px-3">
            Result
          </th>
          <th scope="col" className="px-3">
            Summary
          </th>
          <th scope="col" className="w-24 px-3 max-lg:hidden">
            Trigger
          </th>
          <th scope="col" className="w-24 px-3 text-right">
            Duration
          </th>
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <tr key={run.id} className="relative h-9 border-b hover:bg-hover">
            <td className="px-3">
              <Link to={runPath(run.id)} className="after:absolute after:inset-0 hover:underline">
                <DateTime at={run.startedAt ?? run.queuedAt} />
              </Link>
            </td>
            {automationName && <td className="truncate px-3">{automationName(run.automationId)}</td>}
            <td className="px-3">
              <Status look={runLooks[run.status]} />
            </td>
            <td className="truncate px-3" title={runText(run)}>
              {runText(run) || <span className="text-muted">–</span>}
            </td>
            <td className="px-3 text-muted max-lg:hidden">{triggerLabels[run.trigger]}</td>
            <td className="px-3 text-right text-muted">{runDuration(run)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Result and time of one run on a single line. */
export function RunLine({ run }: { run: RunInfo }) {
  const at = run.finishedAt ?? run.startedAt ?? run.queuedAt;
  return (
    <span className="inline-flex max-w-full flex-wrap items-baseline gap-x-2">
      <Status look={runLooks[run.status]} className="self-center" />
      <span className="text-muted">
        <Ago at={at} />, <DateTime at={at} />
      </span>
    </span>
  );
}
