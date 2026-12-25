import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router';
import type { RunDetail, RunItem } from '../../shared/api';
import { hasCode } from '../api/client';
import { automationsQuery, runQuery } from '../api/queries';
import { plural } from '../lib/format';
import { useWideLayout } from '../lib/hooks';
import { useObservedRun } from '../shell/run-tracker';
import { useRetryRun } from '../shell/use-retry';
import { Button, ExternalLink, TextLink } from '../ui/button';
import { Empty, LoadError, Notice, SkeletonRows } from '../ui/feedback';
import { Page } from '../ui/page';
import { itemLooks, runLooks, Status } from '../ui/status';
import { DateTime } from '../ui/time';
import { runDuration, runPath, triggerLabels } from './runs-table';

export function RunPage() {
  const runId = useParams().runId!;
  const query = useQuery(runQuery(runId));
  const breadcrumb = <TextLink to="/history">Execution history</TextLink>;

  if (query.data) return <RunView key={runId} detail={query.data} breadcrumb={breadcrumb} />;
  return (
    <Page title="Run" breadcrumb={breadcrumb}>
      {hasCode(query.error, 'not_found') ? (
        <p className="text-muted">
          This run no longer exists. Old runs are deleted after the retention period in the{' '}
          <TextLink to="/settings" className="underline">settings</TextLink>.
        </p>
      ) : query.isError ? (
        <LoadError
          error={query.error}
          what="This run"
          onRetry={() => void query.refetch()}
          busy={query.isFetching}
        />
      ) : (
        <SkeletonRows rows={5} className="h-9" label="Loading the run" />
      )}
    </Page>
  );
}

function RunView({ detail: { run, items }, breadcrumb }: { detail: RunDetail; breadcrumb: ReactNode }) {
  const navigate = useNavigate();
  const automations = useQuery(automationsQuery);
  const name = automations.data?.find((automation) => automation.id === run.automationId)?.name ?? run.automationId;
  const retry = useRetryRun(({ run: next }) => void navigate(runPath(next.id)));
  useObservedRun(run);

  const active = run.status === 'queued' || run.status === 'running';
  const facts: [string, ReactNode][] = [
    ['Automation', <TextLink to={`/automations/${encodeURIComponent(run.automationId)}`}>{name}</TextLink>],
    [run.startedAt === null ? 'Queued' : 'Started', <DateTime at={run.startedAt ?? run.queuedAt} />],
    ['Duration', runDuration(run)],
    [
      'Trigger',
      run.retryOf ? (
        <>
          Retry of <TextLink to={runPath(run.retryOf)} className="underline">an earlier run</TextLink>
        </>
      ) : (
        triggerLabels[run.trigger]
      ),
    ],
  ];
  if (run.counts) {
    const { succeeded, failed, skipped } = run.counts;
    facts.push(['Items', `${succeeded} succeeded, ${failed} failed, ${skipped} skipped`]);
  }

  return (
    <Page
      title={run.summary ?? (active ? 'Run in progress' : 'Run')}
      breadcrumb={breadcrumb}
      actions={
        run.retryable && (
          <Button variant="primary" busy={retry.isPending} onClick={() => retry.mutate(run.id)}>
            {run.counts && run.counts.failed > 0 ? `Retry ${plural(run.counts.failed, 'failed item')}` : 'Retry'}
          </Button>
        )
      }
    >
      <dl className="mb-4 grid grid-cols-[6.5rem_minmax(0,1fr)] gap-y-1.5 md:flex md:flex-wrap md:gap-x-10">
        <div className="max-md:contents">
          <dt className="text-xs text-muted max-md:leading-5">Result</dt>
          <dd aria-live="polite">
            <Status look={runLooks[run.status]} />
          </dd>
        </div>
        {facts.map(([label, value]) => (
          <div key={label} className="max-md:contents">
            <dt className="text-xs text-muted max-md:leading-5">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>

      {run.error && (
        <Notice tone={run.status === 'failed' ? 'bad' : 'warn'} className="mb-4">
          {run.error.message}
        </Notice>
      )}

      <section aria-label="Items" className="border-t">
        {items.length === 0 ? (
          <Empty title={active ? 'Waiting for the first result' : 'No items recorded'}>
            {active ? 'Results appear here as soon as they are known.' : 'This run had nothing to report item by item.'}
          </Empty>
        ) : (
          <ItemsTable items={items} />
        )}
      </section>
    </Page>
  );
}

function ItemTitle({ item }: { item: RunItem }) {
  return item.url ? <ExternalLink href={item.url}>{item.title}</ExternalLink> : <>{item.title}</>;
}

function ItemsTable({ items }: { items: RunItem[] }) {
  const wide = useWideLayout();
  if (!wide) {
    return (
      <ul>
        {items.map((item, index) => (
          <li key={index} className="border-b py-2.5 [overflow-wrap:anywhere]">
            <p className="font-medium">
              <ItemTitle item={item} />
            </p>
            <Status look={itemLooks[item.status]} />
            {item.message && <p className="text-muted">{item.message}</p>}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <table className="w-full table-fixed border-collapse">
      <thead className="border-b text-xs text-muted">
        <tr className="h-8">
          <th scope="col" className="w-2/5 px-3">
            Item
          </th>
          <th scope="col" className="w-32 px-3">
            Result
          </th>
          <th scope="col" className="px-3">
            Message
          </th>
        </tr>
      </thead>
      <tbody>
        {items.map((item, index) => (
          <tr key={index} className="border-b align-top [overflow-wrap:anywhere]">
            <td className="px-3 py-2">
              <ItemTitle item={item} />
            </td>
            <td className="px-3 py-2">
              <Status look={itemLooks[item.status]} />
            </td>
            <td className="px-3 py-2 text-muted">{item.message ?? '–'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
