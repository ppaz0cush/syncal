import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { AutomationSummary, RunInfo } from '../../shared/api';
import { describeSchedule } from '../../shared/schedule';
import { automationsQuery } from '../api/queries';
import { runPath, runText } from '../history/runs-table';
import { useDesktopLayout } from '../lib/hooks';
import { useRetryRun } from '../shell/use-retry';
import { Button, ButtonLink, TextLink } from '../ui/button';
import { Empty, LoadError, Notice, SkeletonRows } from '../ui/feedback';
import { Page } from '../ui/page';
import { runLooks, Status } from '../ui/status';
import { Ago, DateTime, Until } from '../ui/time';
import { useAutomationControls } from './controls';

export function AutomationsPage() {
  const { data, error, isPending, isFetching, refetch } = useQuery(automationsQuery);
  const wide = useDesktopLayout();

  let content;
  if (isPending) {
    content = (
      <div className="border-t">
        <SkeletonRows rows={1} className="h-16 max-lg:h-56" before="h-8 max-lg:hidden" label="Loading the automations" />
      </div>
    );
  } else if (!data) {
    content = <LoadError error={error} what="The automations" onRetry={() => void refetch()} busy={isFetching} />;
  } else if (data.length === 0) {
    content = <Empty title="No automations">This version of the app contains no automations.</Empty>;
  } else if (wide) {
    content = (
      <table className="w-full border-collapse border-t">
        <thead className="border-b text-xs text-muted">
          <tr className="h-8">
            <th scope="col" className="px-3">
              Automation
            </th>
            <th scope="col" className="w-36 px-3">
              Status
            </th>
            <th scope="col" className="w-44 px-3">
              Last run
            </th>
            <th scope="col" className="w-44 px-3">
              Schedule
            </th>
            <th scope="col" className="px-3 text-right">
              Actions
            </th>
          </tr>
        </thead>
        {data.map((automation) => (
          <AutomationRows key={automation.id} automation={automation} />
        ))}
      </table>
    );
  } else {
    content = (
      <ul className="border-t">
        {data.map((automation) => (
          <AutomationItem key={automation.id} automation={automation} />
        ))}
      </ul>
    );
  }
  return <Page title="Automations">{content}</Page>;
}

const configurationPath = (automation: AutomationSummary) => `/automations/${encodeURIComponent(automation.id)}`;

function AutomationRows({ automation }: { automation: AutomationSummary }) {
  const { enableSwitch, runButton, dialog } = useAutomationControls(automation);
  const path = configurationPath(automation);
  return (
    <tbody className="border-b align-top">
      <tr>
        <td className="px-3 py-2.5">
          <Link to={path} className="font-medium hover:underline">
            {automation.name}
          </Link>
          <p className="max-w-xl text-muted">{automation.description}</p>
        </td>
        <td className="px-3 py-2.5">{enableSwitch}</td>
        <td className="px-3 py-2.5">
          <LastRun run={automation.lastRun} />
        </td>
        <td className="px-3 py-2.5">
          <NextRun automation={automation} />
        </td>
        <td className="px-3 py-2">
          <div className="flex justify-end gap-2">
            {runButton('sm')}
            <ButtonLink size="sm" to={path} aria-label={`Configure ${automation.name}`} className="max-xl:hidden">
              Configure
            </ButtonLink>
          </div>
          {dialog}
        </td>
      </tr>
      <Attention automation={automation} render={(notice) => (
        <tr>
          <td colSpan={5} className="px-3 pb-3">
            {notice}
          </td>
        </tr>
      )} />
    </tbody>
  );
}

function AutomationItem({ automation }: { automation: AutomationSummary }) {
  const { enableSwitch, runButton, dialog } = useAutomationControls(automation);
  const path = configurationPath(automation);
  return (
    <li className="border-b py-3">
      <h2 className="text-base font-medium">
        <Link to={path}>{automation.name}</Link>
      </h2>
      <p className="text-muted">{automation.description}</p>
      <div className="mt-1">{enableSwitch}</div>
      <dl className="mt-1 grid grid-cols-[5rem_minmax(0,1fr)] gap-y-2">
        <dt className="text-muted">Last run</dt>
        <dd>
          <LastRun run={automation.lastRun} />
        </dd>
        <dt className="text-muted">Schedule</dt>
        <dd>
          <NextRun automation={automation} />
        </dd>
      </dl>
      <Attention automation={automation} render={(notice) => <div className="mt-3">{notice}</div>} />
      <div className="mt-3 flex gap-2">
        {runButton('md')}
        <ButtonLink to={path} aria-label={`Configure ${automation.name}`}>
          Configure
        </ButtonLink>
      </div>
      {dialog}
    </li>
  );
}

function LastRun({ run }: { run: RunInfo | null }) {
  if (!run) return <span className="text-muted">Never</span>;
  const at = run.finishedAt ?? run.startedAt ?? run.queuedAt;
  return (
    <div aria-live="polite">
      <Link to={runPath(run.id)} className="hover:underline">
        <Status look={runLooks[run.status]} />
        <span className="sr-only">, show this run</span>
      </Link>
      <p className="text-muted">
        <Ago at={at} />
        <br />
        <DateTime at={at} />
      </p>
    </div>
  );
}

function NextRun({ automation: { schedule, nextRunAt, followUpAt, enabled } }: { automation: AutomationSummary }) {
  return (
    <>
      <p>{describeSchedule(schedule)}</p>
      {nextRunAt !== null ? (
        <p className="text-muted">
          Next run <Until at={nextRunAt} />
          <br />
          <DateTime at={nextRunAt} />
        </p>
      ) : (
        !enabled && schedule.kind !== 'manual' && <p className="text-muted">Starts when enabled</p>
      )}
      {followUpAt !== null && (
        <p className="mt-1 text-warn">
          Follow-up <Until at={followUpAt} />
          <br />
          <DateTime at={followUpAt} />
        </p>
      )}
    </>
  );
}

/** What needs the user: an unfinished setup, or the failure of the last run. */
export function Attention({
  automation,
  render,
  hideSetupLink,
}: {
  automation: AutomationSummary;
  render: (notice: ReactNode) => ReactNode;
  hideSetupLink?: boolean;
}) {
  const retry = useRetryRun();
  const { issues, lastRun } = automation;
  if (issues.length > 0) {
    return render(
      <Notice
        tone="warn"
        title="Finish the setup and save it to use this automation"
        actions={
          !hideSetupLink && (
            <ButtonLink size="sm" to={configurationPath(automation)}>
              Finish setup
            </ButtonLink>
          )
        }
      >
        <ul className="list-disc pl-4">
          {issues.map((issue) => (
            <li key={issue.code}>{issue.message}</li>
          ))}
        </ul>
      </Notice>,
    );
  }
  if (lastRun?.status === 'failed' || lastRun?.status === 'partial') {
    return render(
      <Notice
        tone={lastRun.status === 'failed' ? 'bad' : 'warn'}
        title={lastRun.status === 'failed' ? 'The last run failed' : 'The last run failed in part'}
        actions={
          <>
            <TextLink to={runPath(lastRun.id)}>Show details</TextLink>
            {lastRun.retryable && (
              <Button size="sm" busy={retry.isPending} onClick={() => retry.mutate(lastRun.id)}>
                Retry
              </Button>
            )}
          </>
        }
      >
        {runText(lastRun)}
      </Notice>,
    );
  }
  return null;
}
