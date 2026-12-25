import { useMutation, useMutationState, useQuery } from '@tanstack/react-query';
import { RefreshCw, Search } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { AutomationDetail } from '../../../shared/api';
import {
  hasExcludedStatuses,
  type EntryStatus,
  type EvaluatedEntry,
  type NerConfig,
  type ReminderOverride,
  type UnresolvedTransfer,
} from '../../../shared/automations/notion-expiration-reminder';
import { formatDayMonthYear, toLocalDate, type LocalDate } from '../../../shared/time';
import { api } from '../../api/client';
import { plural } from '../../lib/format';
import { useDesktopLayout, useNow, useTimeZone } from '../../lib/hooks';
import { Button, ExternalLink, IconButton } from '../../ui/button';
import { Empty, ErrorNotice, LoadError, Notice, SkeletonRows } from '../../ui/feedback';
import { Checkbox, Input, Select } from '../../ui/field';
import { DateTime } from '../../ui/time';
import { useToast } from '../../ui/toast';
import {
  countByStatus,
  evaluateAll,
  filterEntries,
  NO_FILTER,
  sortEntries,
  type EntryFilter,
  type EntrySort,
} from './entries';
import { EntriesTable, sortColumns, type EntryActions, type SaveState } from './entries-table';
import { entryLooks } from './looks';
import { PreviewDialog } from './preview';
import { entriesQuery, refreshEntries, storeOverride, type LoadedEntryList } from './queries';
import { ResetDialog, ResolveDialog, TransferDialog } from './transfer-dialogs';

const SAVED_VISIBLE_MS = 3_000;
const MAX_UNRESOLVED_SHOWN = 5;

interface OverrideChange {
  pageId: string;
  title: string;
  override: ReminderOverride;
}

type OpenDialog =
  | { kind: 'preview' }
  | { kind: 'transfer' | 'reset'; entry: EvaluatedEntry & { expiresOn: LocalDate } }
  | { kind: 'resolve'; unresolved: UnresolvedTransfer };

export function EntriesSection({ automation, config }: { automation: AutomationDetail; config: NerConfig }) {
  const [filter, setFilter] = useState<EntryFilter>(NO_FILTER);
  const [previewing, setPreviewing] = useState(false);

  const { showCompleted } = filter;
  const everything = useQuery({ ...entriesQuery(automation.id, config, true), enabled: showCompleted });
  const openOnly = useQuery({
    ...entriesQuery(automation.id, config, false),
    enabled: !showCompleted || everything.isError,
  });
  const query = showCompleted ? everything : openOnly;
  // The open entries stay in place until the completed ones have arrived, and if they cannot be loaded.
  const data = query.data ?? openOnly.data;
  const refresh = () => void refreshEntries(automation.id);

  return (
    <section aria-labelledby="entries-heading" className="border-t pt-3">
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 id="entries-heading" className="text-base font-semibold">
          Entries
        </h2>
        <div className="ml-auto flex items-center gap-1 text-muted max-sm:w-full">
          <span className="max-sm:flex-1">
            {data ? (
              <>
                Loaded <DateTime at={data.fetchedAt} />
              </>
            ) : (
              query.isPending && 'Loading'
            )}
          </span>
          <IconButton icon={RefreshCw} label="Refresh entries" busy={query.isFetching} onClick={refresh} />
          <Button size="sm" className="ml-1" onClick={() => setPreviewing(true)}>
            Preview next run
          </Button>
        </div>
      </div>
      {!data && query.isPending ? (
        <SkeletonRows
          rows={10}
          className="h-9 max-lg:h-32"
          before="h-19 max-lg:h-36"
          label="Loading the entries from Notion"
        />
      ) : !data ? (
        <LoadError error={query.error} what="The entries" onRetry={refresh} busy={query.isFetching} />
      ) : (
        <>
          {query.isError && (
            <ErrorNotice
              error={query.error}
              title={
                showCompleted && !everything.data
                  ? 'The completed entries could not be loaded'
                  : 'The entries could not be refreshed'
              }
              className="mb-3"
            />
          )}
          <EntryList
            automation={automation}
            config={config}
            list={data}
            isComplete={everything.data !== undefined && data === everything.data}
            isLoading={query.isFetching}
            filter={filter}
            onFilter={setFilter}
          />
        </>
      )}
      {previewing && <PreviewDialog automationId={automation.id} onClose={() => setPreviewing(false)} />}
    </section>
  );
}

function useOverrides(automationId: string) {
  const toast = useToast();
  const mutationKey = useMemo(() => ['ner-override', automationId], [automationId]);
  const [finished, setFinished] = useState<ReadonlyMap<string, SaveState>>(new Map());
  const [message, setMessage] = useState('');
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const mark = (pageId: string, state: SaveState | null) => {
    clearTimeout(timers.current.get(pageId));
    setFinished((map) => {
      const next = new Map(map);
      if (state) next.set(pageId, state);
      else next.delete(pageId);
      return next;
    });
    if (state === 'saved') timers.current.set(pageId, setTimeout(() => mark(pageId, null), SAVED_VISIBLE_MS));
  };

  const { mutate } = useMutation({
    mutationKey,
    // One after the other, so that quick changes of one row arrive in order.
    scope: { id: mutationKey.join() },
    mutationFn: ({ pageId, override }: OverrideChange) =>
      api.action<{ override: ReminderOverride }>(automationId, 'setOverride', { pageId, override }),
    onMutate: ({ pageId, title }) => {
      mark(pageId, null);
      setMessage(`Saving ${title}`);
    },
    onSuccess: ({ override }, { pageId, title }) => {
      storeOverride(automationId, pageId, override);
      mark(pageId, 'saved');
      setMessage(`${title} saved`);
    },
    onError: (error, change) => {
      mark(change.pageId, 'failed');
      setMessage('');
      toast.failure(
        `Saving “Notify before” of ${change.title}`,
        error,
        <Button size="sm" onClick={() => mutate(change)}>
          Try again
        </Button>,
      );
    },
  });

  const pending = useMutationState({
    filters: { mutationKey, status: 'pending' },
    select: (mutation) => mutation.state.variables as OverrideChange,
  });
  const unsaved = useMemo(() => new Map(pending.map(({ pageId, override }) => [pageId, override])), [pending]);
  const saveStates = useMemo(() => {
    const states = new Map(finished);
    for (const pageId of unsaved.keys()) states.set(pageId, 'saving');
    return states;
  }, [finished, unsaved]);
  return { save: mutate, unsaved, saveStates, message };
}

function EntryList({
  automation,
  config,
  list,
  isComplete,
  isLoading,
  filter,
  onFilter: setFilter,
}: {
  automation: AutomationDetail;
  config: NerConfig;
  list: LoadedEntryList;
  /** Whether completed entries are part of the list. */
  isComplete: boolean;
  isLoading: boolean;
  filter: EntryFilter;
  onFilter: Dispatch<SetStateAction<EntryFilter>>;
}) {
  const timeZone = useTimeZone();
  const desktop = useDesktopLayout();
  const { save, unsaved, saveStates, message } = useOverrides(automation.id);
  const [sort, setSort] = useState<EntrySort>(null);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const change = (patch: Partial<EntryFilter>) => setFilter((current) => ({ ...current, ...patch }));

  // The server's clock, continued from the moment the list arrived. A tab left open overnight shows the new day.
  const now = list.fetchedAt + Math.max(0, useNow() - list.loadedAt);
  const localToday = toLocalDate(now, timeZone);
  const today = localToday > list.today ? localToday : list.today;
  // Only a transfer in progress depends on the time of day.
  const relevantNow = list.entries.some((entry) => entry.transfer?.state === 'in_progress') ? now : list.fetchedAt;

  const entries = useMemo(
    () => evaluateAll(list, config, unsaved, today, relevantNow),
    [list, config, unsaved, today, relevantNow],
  );
  const counts = useMemo(() => countByStatus(entries, filter.showCompleted), [entries, filter.showCompleted]);

  // Rows keep their place while they are edited. They are arranged again when the view or the loaded data changes.
  /* oxlint-disable react/exhaustive-deps -- `entries` changes with every edit, so what it depends on is listed instead */
  const order = useMemo(
    () => sortEntries(filterEntries(entries, filter), sort).map((entry) => entry.pageId),
    [list.fetchedAt, isComplete, config, today, filter, sort],
  );
  /* oxlint-enable react/exhaustive-deps */
  const rows = useMemo(() => {
    const byId = new Map(entries.map((entry) => [entry.pageId, entry]));
    return order.flatMap((pageId) => byId.get(pageId) ?? []);
  }, [entries, order]);

  const actions = useMemo<EntryActions>(
    () => ({
      setOverride: (entry, override) =>
        save({ pageId: entry.pageId, title: entry.title || 'Untitled', override }),
      transfer: (entry) => {
        if (entry.expiresOn !== null) {
          setDialog({ kind: 'transfer', entry: { ...entry, expiresOn: entry.expiresOn } });
        }
      },
      resolve: ({ pageId, expiresOn, title, url, transfer }) => {
        if (expiresOn !== null && transfer) {
          setDialog({ kind: 'resolve', unresolved: { pageId, expiresOn, title, url, transfer } });
        }
      },
      reset: (entry) => {
        if (entry.expiresOn !== null) setDialog({ kind: 'reset', entry: { ...entry, expiresOn: entry.expiresOn } });
      },
    }),
    [save],
  );
  const closeDialog = useCallback(() => setDialog(null), []);

  // Back to the start of the list, but only when it was scrolled out of view.
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (top.current && top.current.getBoundingClientRect().top < 0) top.current.scrollIntoView();
  }, [filter, sort]);

  const completed = entries.filter((entry) => entry.excludedStatus !== null).length;
  const canHide = hasExcludedStatuses(config);
  const isFiltered = filter.search.trim() !== '' || filter.status !== null;

  return (
    <>
      {list.unresolved.length > 0 && (
        <UnresolvedNotice
          unresolved={list.unresolved}
          entries={entries}
          onShow={filter.status === 'uncertain' ? null : () => setFilter({ ...NO_FILTER, status: 'uncertain' })}
          onResolve={(unresolved) => setDialog({ kind: 'resolve', unresolved })}
        />
      )}
      {list.truncated && (
        <Notice tone="warn" className="mb-3" title="Not all entries are shown">
          There are more entries than this table can load. It shows{' '}
          {plural(list.entries.length, 'entry', 'entries')}. Archive or delete old entries in Notion to see the rest.
        </Notice>
      )}

      <div ref={top} className="mb-2 flex scroll-mt-2 flex-wrap items-center gap-2">
        <span className="relative max-md:w-full">
          <Search
            size={14}
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted"
          />
          <Input
            type="search"
            aria-label="Search entries by name"
            placeholder="Search by name"
            className="pl-7 md:w-56"
            value={filter.search}
            onChange={(event) => change({ search: event.target.value })}
          />
        </span>
        <Select
          aria-label="Filter by transfer status"
          wrapperClassName="max-md:w-[calc(50%-0.25rem)]"
          value={filter.status ?? ''}
          onChange={(event) => change({ status: (event.target.value || null) as EntryStatus | null })}
        >
          <option value="">All statuses ({counts.get(null)!.toLocaleString('en-US')})</option>
          {(Object.keys(entryLooks) as EntryStatus[])
            .filter((status) => counts.has(status) || status === filter.status)
            .map((status) => (
              <option key={status} value={status}>
                {entryLooks[status].label} ({(counts.get(status) ?? 0).toLocaleString('en-US')})
              </option>
            ))}
        </Select>
        {!desktop && (
          <Select
            aria-label="Sort entries"
            wrapperClassName="max-md:w-[calc(50%-0.25rem)]"
            value={sort ? `${sort.column}${sort.descending ? ' desc' : ''}` : ''}
            onChange={({ target }) => {
              const [column, direction] = target.value.split(' ');
              const match = sortColumns.find((item) => item.column === column);
              setSort(match ? { column: match.column, descending: direction === 'desc' } : null);
            }}
          >
            <option value="">Needs attention first</option>
            {sortColumns.flatMap(({ column, label }) => [
              <option key={column} value={column}>
                {label}, ascending
              </option>,
              <option key={`${column} desc`} value={`${column} desc`}>
                {label}, descending
              </option>,
            ])}
          </Select>
        )}
        {canHide && (
          <Checkbox
            label={`Show completed${completed > 0 ? ` (${completed.toLocaleString('en-US')})` : ''}`}
            checked={filter.showCompleted}
            onChange={({ target: { checked } }) =>
              change({
                showCompleted: checked,
                ...(filter.status === 'excluded' && !checked ? { status: null } : {}),
              })
            }
          />
        )}
        <span role="status" className="ml-auto text-muted">
          {filter.showCompleted && !isComplete && isLoading
            ? 'Loading completed entries'
            : isFiltered || rows.length < entries.length
              ? `${rows.length.toLocaleString('en-US')} of ${plural(entries.length, 'entry', 'entries')}`
              : plural(entries.length, 'entry', 'entries')}
        </span>
      </div>

      {rows.length > 0 ? (
        <EntriesTable
          entries={rows}
          defaultLeadDays={config.defaultLeadDays}
          saveStates={saveStates}
          actions={actions}
          sort={sort}
          onSort={setSort}
        />
      ) : (
        <div className="border-t">
          {entries.length === 0 && (isComplete || !canHide) ? (
            <Empty title="No entries">This data source is empty. Entries appear here once you add them in Notion.</Empty>
          ) : isFiltered && entries.length > 0 ? (
            <Empty title="No entries match">
              <Button size="sm" onClick={() => setFilter(NO_FILTER)}>
                Clear search and filter
              </Button>
            </Empty>
          ) : (
            <Empty title="No open entries">Turn on “Show completed” to see the completed ones.</Empty>
          )}
        </div>
      )}
      <span role="status" className="sr-only">
        {message}
      </span>

      {dialog?.kind === 'transfer' && (
        <TransferDialog automation={automation} entry={dialog.entry} today={today} onClose={closeDialog} />
      )}
      {dialog?.kind === 'reset' && (
        <ResetDialog
          automation={automation}
          entry={dialog.entry}
          next={evaluateAll({ ...list, entries: [{ ...dialog.entry, transfer: null }] }, config, unsaved, today, now)[0]!}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'resolve' && (
        <ResolveDialog automation={automation} unresolved={dialog.unresolved} onClose={closeDialog} />
      )}
    </>
  );
}

/** Rows of the table offer their own "Resolve". Only transfers without a visible row are listed here. */
function UnresolvedNotice({
  unresolved,
  entries,
  onShow,
  onResolve,
}: {
  unresolved: UnresolvedTransfer[];
  entries: EvaluatedEntry[];
  /** Null while the table already shows only unconfirmed entries. */
  onShow: (() => void) | null;
  onResolve: (unresolved: UnresolvedTransfer) => void;
}) {
  const [all, setAll] = useState(false);
  const inTable = new Set(
    entries
      .filter((entry) => entry.status === 'uncertain' && entry.excludedStatus === null)
      .map((entry) => `${entry.pageId} ${entry.expiresOn}`),
  );
  const others = unresolved.filter((item) => !inTable.has(`${item.pageId} ${item.expiresOn}`));
  const shown = all ? others : others.slice(0, MAX_UNRESOLVED_SHOWN);
  return (
    <Notice
      tone="warn"
      className="mb-3"
      title={
        unresolved.length === 1 ? '1 transfer is unconfirmed' : `${plural(unresolved.length, 'transfer')} are unconfirmed`
      }
      actions={
        others.length < unresolved.length &&
        onShow && (
          <Button size="sm" onClick={onShow}>
            Show in the table
          </Button>
        )
      }
    >
      <p>
        TickTick may or may not have created{' '}
        {unresolved.length === 1 ? 'this task' : 'these tasks'}. The next run checks before it creates anything again.
      </p>
      {others.length > 0 && (
        <>
          <p className="mt-1.5">Not in the table, because the entry is completed, was removed or has another date:</p>
          <ul>
            {shown.map((item) => (
              <li
                key={`${item.pageId} ${item.expiresOn}`}
                className="flex min-h-8 items-center gap-3 touch:min-h-12"
              >
                <span className="min-w-0">
                  <ExternalLink href={item.url}>{item.title || 'Untitled'}</ExternalLink>
                  <span className="text-muted">, expires {formatDayMonthYear(item.expiresOn)}</span>
                </span>
                <Button
                  size="sm"
                  className="max-md:ml-auto"
                  aria-label={`Resolve ${item.title || 'Untitled'}`}
                  onClick={() => onResolve(item)}
                >
                  Resolve
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      {shown.length < others.length && (
        <Button size="sm" variant="ghost" className="mt-1 -ml-2" onClick={() => setAll(true)}>
          Show all {others.length.toLocaleString('en-US')}
        </Button>
      )}
    </Notice>
  );
}
