import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { RUN_STATUSES } from '../../shared/api';
import { automationsQuery, runsQuery } from '../api/queries';
import { plural } from '../lib/format';
import { useTimeZone } from '../lib/hooks';
import { Button } from '../ui/button';
import { Empty, ErrorNotice, LoadError, SkeletonRows } from '../ui/feedback';
import { DateInput, Field, Select } from '../ui/field';
import { Page } from '../ui/page';
import { runLooks } from '../ui/status';
import { readFilters, toRunQuery, writeFilters, type HistoryFilters } from './filters';
import { RunsTable } from './runs-table';

const PAGE_SIZE = 50;
const DATE_ERROR = 'Use a date such as 31/12/2026';

export function HistoryPage() {
  const timeZone = useTimeZone();
  const [params, setParams] = useSearchParams();
  const filters = readFilters(params);
  const [invalid, setInvalid] = useState({ from: false, to: false });
  const automations = useQuery(automationsQuery);
  const runs = useInfiniteQuery(runsQuery({ ...toRunQuery(filters, timeZone), limit: PAGE_SIZE }));

  const names = useMemo(
    () => new Map(automations.data?.map((automation) => [automation.id, automation.name])),
    [automations.data],
  );
  const change = (patch: Partial<HistoryFilters>) =>
    setParams(writeFilters({ ...filters, ...patch }), { replace: true, preventScrollReset: true });
  const filtered = Object.values(filters).some((value) => value !== null);
  const list = runs.data?.pages.flatMap((page) => page.runs) ?? [];

  return (
    <Page title="Execution history">
      <form
        role="search"
        aria-label="Filter runs"
        onSubmit={(event) => event.preventDefault()}
        className="mb-3 grid grid-cols-2 items-start gap-3 md:flex md:flex-wrap"
      >
        <Field label="Automation" className="max-md:col-span-2 md:w-56">
          {(control) => (
            <Select
              {...control}
              wrapperClassName="w-full"
              value={filters.automation ?? ''}
              onChange={(event) => change({ automation: event.target.value || null })}
            >
              <option value="">All automations</option>
              {automations.data?.map((automation) => (
                <option key={automation.id} value={automation.id}>
                  {automation.name}
                </option>
              ))}
              {filters.automation && !names.has(filters.automation) && (
                <option value={filters.automation}>{filters.automation}</option>
              )}
            </Select>
          )}
        </Field>
        <Field label="Result" className="max-md:col-span-2 md:w-44">
          {(control) => (
            <Select
              {...control}
              wrapperClassName="w-full"
              value={filters.status ?? ''}
              onChange={(event) => change({ status: RUN_STATUSES.find((s) => s === event.target.value) ?? null })}
            >
              <option value="">All results</option>
              {RUN_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {runLooks[status].label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="From" error={invalid.from ? DATE_ERROR : null} className="md:w-36">
          {(control) => (
            <DateInput
              {...control}
              label="the first day"
              className="w-full"
              value={filters.from}
              onChange={(from) => change({ from })}
              onInvalid={(from) => setInvalid((state) => ({ ...state, from }))}
            />
          )}
        </Field>
        <Field label="To" error={invalid.to ? DATE_ERROR : null} className="md:w-36">
          {(control) => (
            <DateInput
              {...control}
              label="the last day"
              className="w-full"
              value={filters.to}
              onChange={(to) => change({ to })}
              onInvalid={(to) => setInvalid((state) => ({ ...state, to }))}
            />
          )}
        </Field>
        {filtered && (
          <Button variant="ghost" className="max-md:col-span-2 md:mt-6" onClick={() => setParams({}, { replace: true })}>
            Clear filters
          </Button>
        )}
      </form>

      <div className="border-t">
        {runs.isPending ? (
          <SkeletonRows
            rows={8}
            className="h-9 max-md:h-20"
            before="h-8 max-md:hidden"
            label="Loading the history"
          />
        ) : runs.isError && !runs.data ? (
          <div className="pt-3">
            <LoadError
              error={runs.error}
              what="The history"
              onRetry={() => void runs.refetch()}
              busy={runs.isFetching}
            />
          </div>
        ) : list.length === 0 ? (
          filtered ? (
            <Empty title="No runs match these filters">Choose other filters, or clear them to see all runs.</Empty>
          ) : (
            <Empty title="Nothing has run yet">Every run appears here with its result and the items it handled.</Empty>
          )
        ) : (
          <>
            <RunsTable runs={list} automationName={(id) => names.get(id) ?? id} />
            {runs.isFetchNextPageError && (
              <ErrorNotice error={runs.error} title="More runs could not be loaded" className="mt-3" />
            )}
            <div className="flex items-center gap-3 pt-3 text-muted">
              <span role="status">
                {plural(list.length, 'run')}
                {runs.hasNextPage ? ' loaded' : ''}
              </span>
              {runs.hasNextPage && (
                <Button size="sm" busy={runs.isFetchingNextPage} onClick={() => void runs.fetchNextPage()}>
                  Load more
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </Page>
  );
}
