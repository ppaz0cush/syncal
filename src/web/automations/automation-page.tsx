import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { useParams } from 'react-router';
import type { AutomationDetail } from '../../shared/api';
import { api, hasCode } from '../api/client';
import { automationQuery, automationsQuery, keys } from '../api/queries';
import { RunLine, RunsTable, runText } from '../history/runs-table';
import { Button, TextLink } from '../ui/button';
import { LoadError, Notice, Skeleton, SkeletonRows } from '../ui/feedback';
import { Page } from '../ui/page';
import { Attention } from './automations-page';
import { useAutomationControls } from './controls';
import { moduleQuery } from './registry';
import { ScheduleRow } from './schedule-editor';
import { SettingRow } from './setting-row';

const RECENT_RUNS = 5;

export function AutomationPage() {
  const id = useParams().id!;
  const query = useQuery(automationQuery(id));
  const breadcrumb = <TextLink to="/">Automations</TextLink>;

  const known = useQueryClient()
    .getQueryData(automationsQuery.queryKey)
    ?.find((automation) => automation.id === id);

  if (query.data) return <AutomationView key={id} automation={query.data} breadcrumb={breadcrumb} />;
  return (
    <Page
      title={known?.name ?? 'Automation'}
      description={known?.description ?? (query.isPending && <Skeleton className="my-1 w-80 max-w-full" />)}
      breadcrumb={breadcrumb}
    >
      {hasCode(query.error, 'not_found') ? (
        <p className="text-muted">This automation does not exist in this version of the app.</p>
      ) : query.isError ? (
        <LoadError
          error={query.error}
          what="This automation"
          onRetry={() => void query.refetch()}
          busy={query.isFetching}
        />
      ) : (
        <SkeletonRows rows={3} className="h-10" label="Loading the automation" />
      )}
    </Page>
  );
}

function AutomationView({ automation, breadcrumb }: { automation: AutomationDetail; breadcrumb: ReactNode }) {
  const module = useQuery(moduleQuery(automation.type));
  const { enableSwitch, runButton, dialog } = useAutomationControls(automation);
  const Module = module.data?.Page;

  return (
    <Page
      title={automation.name}
      description={automation.description}
      breadcrumb={breadcrumb}
      actions={
        <>
          <span className="mr-2">{enableSwitch}</span>
          {runButton('md')}
          {dialog}
        </>
      }
    >
      <Attention automation={automation} hideSetupLink render={(notice) => <div className="mb-4">{notice}</div>} />
      <ScheduleRow automation={automation} />
      {module.isPending ? (
        <SkeletonRows rows={4} className="h-10" label="Loading the configuration" />
      ) : module.isError ? (
        <Notice
          tone="bad"
          title="The configuration could not be loaded"
          actions={<Button onClick={() => window.location.reload()}>Reload</Button>}
        >
          The app has probably been updated since you opened it. Reload the page to use the latest version.
        </Notice>
      ) : (
        <>
          <RecentRunsRow automation={automation} defaultOpen={!Module} />
          {Module && <Module automation={automation} />}
        </>
      )}
    </Page>
  );
}

function RecentRunsRow({ automation, defaultOpen }: { automation: AutomationDetail; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const { lastRun } = automation;
  return (
    <SettingRow
      label="Last run"
      open={open}
      onToggle={setOpen}
      openLabel="Show"
      closeLabel="Hide"
      summary={
        <div aria-live="polite">
          {lastRun ? (
            <>
              <RunLine run={lastRun} />
              {lastRun.status === 'success' || lastRun.status === 'skipped' ? (
                <span className="text-muted">
                  <span className="max-md:hidden"> · </span>
                  {runText(lastRun)}
                </span>
              ) : null}
            </>
          ) : (
            <span className="text-muted">Never</span>
          )}
        </div>
      }
    >
      <RecentRuns automationId={automation.id} />
    </SettingRow>
  );
}

function RecentRuns({ automationId }: { automationId: string }) {
  const query = useQuery({
    queryKey: [...keys.runs, 'recent', automationId],
    queryFn: async ({ signal }) => (await api.runs({ automationId, limit: RECENT_RUNS }, signal)).runs,
  });
  if (query.isPending) return <SkeletonRows rows={3} className="h-9" label="Loading the recent runs" />;
  if (!query.data) {
    return (
      <LoadError
        error={query.error}
        what="The recent runs"
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
      />
    );
  }
  if (query.data.length === 0) return <p className="text-muted">This automation has not run yet.</p>;
  return (
    <>
      <RunsTable runs={query.data} />
      <p className="mt-2">
        <TextLink to={`/history?automation=${encodeURIComponent(automationId)}`}>All runs of this automation</TextLink>
      </p>
    </>
  );
}
