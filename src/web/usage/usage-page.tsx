import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { UsageReport } from '../../shared/usage';
import { errorMessage } from '../api/client';
import { connectionsQuery, integrationsQuery, usageQuery } from '../api/queries';
import { useNow } from '../lib/hooks';
import { Button, ButtonLink } from '../ui/button';
import { Empty, LoadError, Notice, SkeletonRows } from '../ui/feedback';
import { Page } from '../ui/page';
import { Ago } from '../ui/time';
import { AppSection } from './app-section';
import { AttentionSection } from './attention-section';
import { LimitsSection } from './limits-section';
import { findUsageSource } from './summary';
import { UnavailableSection } from './unavailable-section';
import { VerdictLine } from './verdict-line';

/** Numbers of a tab that was left open longer than this do not say that everything is good now. */
const OUTDATED_AFTER_MS = 3_600_000;

export function UsagePage() {
  const integrations = useQuery(integrationsQuery);
  const connections = useQuery(connectionsQuery);
  const source = integrations.data && connections.data ? findUsageSource(integrations.data, connections.data) : undefined;
  const connectionId = source?.connection?.id;
  const usage = useQuery({ ...usageQuery(connectionId ?? ''), enabled: connectionId !== undefined });

  const report = usage.data;
  const name = source?.integration.name ?? '';
  let content: ReactNode;
  if (source === undefined) {
    const failed = integrations.isError && !integrations.data ? integrations : connections;
    content = failed.isError ? (
      <LoadError
        error={failed.error}
        what="The connections"
        onRetry={() => void Promise.all([integrations.refetch(), connections.refetch()])}
        busy={integrations.isFetching || connections.isFetching}
      />
    ) : (
      <Loading />
    );
  } else if (source === null) {
    content = <Empty title="Nothing to show">No integration of this version reports its usage.</Empty>;
  } else if (source.connection === null) {
    content = (
      <Empty title={`${name} is not connected`}>
        <p>Add a connection to see how much of its free limits is used.</p>
        <ButtonLink to={`/integrations?add=${encodeURIComponent(source.integration.id)}`} variant="primary" className="mt-3">
          Connect {name}
        </ButtonLink>
      </Empty>
    );
  } else if (report) {
    content = <Report report={report} serviceName={name} refreshError={usage.error} />;
  } else if (usage.isError) {
    content = (
      <LoadError error={usage.error} what="The usage" onRetry={() => void usage.refetch()} busy={usage.isFetching} />
    );
  } else {
    content = <Loading />;
  }

  return (
    <Page
      title="Usage"
      description={
        name && (
          <span className="[overflow-wrap:anywhere]">
            {name} free limits{report && ` · ${report.accountName}`}
          </span>
        )
      }
      actions={
        report && (
          <>
            <span className="text-muted">
              Updated <Ago at={report.readAt} />
            </span>
            <Button busy={usage.isFetching} onClick={() => void usage.refetch()}>
              Refresh
            </Button>
          </>
        )
      }
    >
      {content}
    </Page>
  );
}

function Loading() {
  return <SkeletonRows rows={8} className="h-14 lg:h-9" before="h-9" label="Loading the usage" />;
}

function Report({
  report,
  serviceName,
  refreshError,
}: {
  report: UsageReport;
  serviceName: string;
  refreshError: Error | null;
}) {
  const now = useNow();
  const outdated = refreshError !== null || now - report.readAt > OUTDATED_AFTER_MS;
  return (
    <div className="space-y-8">
      <div className="space-y-3">
        <VerdictLine report={report} outdated={outdated} />
        {refreshError && (
          <Notice tone="bad" live title="The usage could not be refreshed">
            <p>{errorMessage(refreshError)}</p>
            <p>
              The numbers below were read{' '}
              <span aria-live="off">
                <Ago at={report.readAt} />
              </span>
              .
            </p>
          </Notice>
        )}
        {report.warnings.map((warning) => (
          <Notice key={warning} tone="warn">
            {warning}
          </Notice>
        ))}
      </div>
      <AttentionSection report={report} />
      <LimitsSection metrics={report.metrics} />
      <AppSection report={report} serviceName={serviceName} />
      <UnavailableSection entries={report.unavailable} serviceName={serviceName} />
    </div>
  );
}
