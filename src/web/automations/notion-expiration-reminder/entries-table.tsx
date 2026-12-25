import { ArrowDown, ArrowUp, Check, Send } from 'lucide-react';
import { memo, useCallback, useRef, useState, type FocusEvent, type ReactNode } from 'react';
import {
  canTransferNow,
  type EvaluatedEntry,
  type ReminderOverride,
} from '../../../shared/automations/notion-expiration-reminder';
import { formatDayMonthYear } from '../../../shared/time';
import { useDesktopLayout } from '../../lib/hooks';
import { Button, IconButton, Spinner } from '../../ui/button';
import { cx } from '../../ui/cx';
import { Status } from '../../ui/status';
import { describeRemaining, nextSort, plannedTransfer, type EntrySort, type SortColumn } from './entries';
import { entryLooks } from './looks';
import { ReminderSelect } from './reminder-select';
import { useRowWindow } from './use-row-window';

export type SaveState = 'saving' | 'saved' | 'failed';

export interface EntryActions {
  setOverride: (entry: EvaluatedEntry, override: ReminderOverride) => void;
  transfer: (entry: EvaluatedEntry) => void;
  resolve: (entry: EvaluatedEntry) => void;
  reset: (entry: EvaluatedEntry) => void;
}

interface RowProps {
  entry: EvaluatedEntry;
  defaultLeadDays: number;
  saveState: SaveState | undefined;
  actions: EntryActions;
}

export const sortColumns: { column: SortColumn; label: string; className: string }[] = [
  { column: 'title', label: 'Name', className: '' },
  { column: 'expiresOn', label: 'Expiration date', className: 'w-32' },
  { column: 'daysRemaining', label: 'Time remaining', className: 'w-32' },
  { column: 'leadDays', label: 'Notify before', className: 'w-42' },
  { column: 'transferOn', label: 'Next transfer', className: 'w-29' },
  { column: 'status', label: 'Transfer status', className: 'w-32 min-[88rem]:w-80 min-[110rem]:w-112' },
];

export function EntriesTable({
  entries,
  defaultLeadDays,
  saveStates,
  actions,
  sort,
  onSort,
}: {
  entries: EvaluatedEntry[];
  defaultLeadDays: number;
  saveStates: ReadonlyMap<string, SaveState>;
  actions: EntryActions;
  sort: EntrySort;
  onSort: (sort: EntrySort) => void;
}) {
  const desktop = useDesktopLayout();
  const container = useRef<HTMLElement>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const pinned = focused === null ? -1 : entries.findIndex((entry) => entry.pageId === focused);
  const slots = useRowWindow(container, entries.length, desktop ? 36 : 128, pinned);

  const onFocus = useCallback((event: FocusEvent) => {
    setFocused((event.target as HTMLElement).closest<HTMLElement>('[data-row]')?.dataset['row'] ?? null);
  }, []);
  const onBlur = useCallback((event: FocusEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null);
  }, []);
  const rowProps = (entry: EvaluatedEntry): RowProps => ({
    entry,
    defaultLeadDays,
    saveState: saveStates.get(entry.pageId),
    actions,
  });

  if (!desktop) {
    return (
      <ul
        ref={(element) => {
          container.current = element;
        }}
        onFocus={onFocus}
        onBlur={onBlur}
        className="border-t"
      >
        {slots.map((slot) =>
          'gap' in slot ? (
            <li key={slot.key} aria-hidden style={{ height: slot.gap }} />
          ) : (
            <EntryItem
              key={entries[slot.index]!.pageId}
              position={slot.index + 1}
              count={entries.length}
              {...rowProps(entries[slot.index]!)}
            />
          ),
        )}
      </ul>
    );
  }
  return (
    <table aria-rowcount={entries.length + 1} aria-label="Entries" className="w-full table-fixed border-collapse">
      <thead className="sticky top-0 z-10 bg-canvas text-xs text-muted shadow-[inset_0_-1px_0_var(--color-line)]">
        <tr aria-rowindex={1} className="h-8">
          {sortColumns.map(({ column, label, className }) => {
            const active = sort?.column === column;
            const Arrow = active && sort.descending ? ArrowDown : ArrowUp;
            return (
              <th
                key={column}
                scope="col"
                aria-sort={active ? (sort.descending ? 'descending' : 'ascending') : 'none'}
                className={cx('p-0', className)}
              >
                <button
                  type="button"
                  onClick={() => onSort(nextSort(sort, column))}
                  className={cx(
                    'group flex h-8 w-full items-center gap-1 px-2 text-left font-medium whitespace-nowrap -outline-offset-2 hover:text-fg',
                    active && 'text-fg',
                  )}
                >
                  {label}
                  <Arrow
                    size={12}
                    aria-hidden
                    className={cx('shrink-0', !active && 'opacity-0 group-hover:opacity-60 group-focus-visible:opacity-60')}
                  />
                </button>
              </th>
            );
          })}
          <th scope="col" className="w-21 px-2 text-right">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody
        ref={(element) => {
          container.current = element;
        }}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        {slots.map((slot) =>
          'gap' in slot ? (
            <tr key={slot.key} aria-hidden>
              <td colSpan={7} className="p-0" style={{ height: slot.gap }} />
            </tr>
          ) : (
            <EntryRow
              key={entries[slot.index]!.pageId}
              rowIndex={slot.index + 2}
              {...rowProps(entries[slot.index]!)}
            />
          ),
        )}
      </tbody>
    </table>
  );
}

const EntryRow = memo(function EntryRow({ rowIndex, ...props }: RowProps & { rowIndex: number }) {
  const { entry } = props;
  const finished = entry.excludedStatus !== null;
  return (
    <tr
      data-row={entry.pageId}
      aria-rowindex={rowIndex}
      className={cx('group/row h-9 border-b hover:bg-hover', finished && 'text-muted')}
    >
      <td className="relative truncate px-2 font-medium">
        <EntryName entry={entry} />
      </td>
      <td className="relative truncate px-2">
        <ExpirationDate entry={entry} />
      </td>
      <td className="relative truncate px-2">
        <Remaining entry={entry} />
      </td>
      <td className="pr-1 pl-0">
        <NotifyBefore {...props} />
      </td>
      <td className="relative truncate px-2">
        <NextTransfer entry={entry} />
      </td>
      <td className="relative truncate px-2" title={entry.reason}>
        <Status look={entryLooks[entry.status]} />
        <span className="ml-2 text-muted max-[88rem]:sr-only">{entry.reason}</span>
      </td>
      <td className="px-2 text-right">
        <RowAction {...props} />
      </td>
    </tr>
  );
});

const EntryItem = memo(function EntryItem({
  position,
  count,
  ...props
}: RowProps & { position: number; count: number }) {
  const { entry } = props;
  return (
    <li
      data-row={entry.pageId}
      aria-posinset={position}
      aria-setsize={count}
      className={cx('relative h-32 overflow-hidden border-b py-2', entry.excludedStatus !== null && 'text-muted')}
    >
      <p className="truncate text-base font-medium">
        <EntryName entry={entry} />
      </p>
      <p className="truncate">
        <ExpirationDate entry={entry} />
        {entry.daysRemaining !== null && (
          <>
            {' · '}
            <Remaining entry={entry} />
          </>
        )}
      </p>
      <p className="truncate">
        <Status look={entryLooks[entry.status]} />
        <span className="ml-2 text-muted">{entry.reason}</span>
      </p>
      <div className="mt-2 flex items-center justify-between gap-2">
        <div className="w-60 min-w-0">
          <NotifyBefore {...props} framed />
        </div>
        <RowAction {...props} />
      </div>
    </li>
  );
});

const displayName = (entry: EvaluatedEntry) => entry.title || 'Untitled';

function EntryName({ entry }: { entry: EvaluatedEntry }) {
  return (
    <a
      href={entry.url}
      target="_blank"
      rel="noreferrer"
      title={displayName(entry)}
      className="underline-offset-2 hover:underline"
    >
      {displayName(entry)}
      <span className="sr-only"> (opens Notion in a new tab)</span>
    </a>
  );
}

function ExpirationDate({ entry }: { entry: EvaluatedEntry }) {
  if (entry.expiresOn !== null) return formatDayMonthYear(entry.expiresOn);
  return <span className="text-warn">{entry.expirationIssue === 'invalid' ? 'Unreadable date' : 'No date'}</span>;
}

function Remaining({ entry }: { entry: EvaluatedEntry }): ReactNode {
  const { daysRemaining, excludedStatus } = entry;
  if (daysRemaining === null) return <span className="text-muted">–</span>;
  const text = describeRemaining(daysRemaining);
  if (excludedStatus !== null) return text;
  if (daysRemaining < 0) return <span className="font-medium text-bad">{text}</span>;
  return daysRemaining === 0 ? <span className="font-medium text-warn">{text}</span> : text;
}

function NextTransfer({ entry }: { entry: EvaluatedEntry }) {
  const date = plannedTransfer(entry);
  if (entry.status === 'due') return 'Next run';
  return date === null ? <span className="text-muted">–</span> : formatDayMonthYear(date);
}

function NotifyBefore({ entry, defaultLeadDays, saveState, actions, framed }: RowProps & { framed?: boolean }) {
  return (
    <span className="flex items-center gap-1">
      <span className="min-w-0 flex-1">
        <ReminderSelect
          aria-label={`Notify before, ${displayName(entry)}`}
          quiet={!framed}
          value={entry.override}
          defaultLeadDays={defaultLeadDays}
          onChange={(override) => actions.setOverride(entry, override)}
        />
      </span>
      <span className="flex w-4 shrink-0 justify-center">
        {saveState === 'saving' && <Spinner className="text-muted" />}
        {saveState === 'saved' && <Check size={14} aria-hidden className="text-ok" />}
        {saveState === 'failed' && (
          <span aria-hidden title="Not saved" className="font-bold text-bad">
            !
          </span>
        )}
      </span>
    </span>
  );
}

function RowAction({ entry, actions }: RowProps) {
  const name = displayName(entry);
  if (entry.status === 'uncertain') {
    return (
      <Button size="sm" aria-label={`Resolve the transfer of ${name}`} onClick={() => actions.resolve(entry)}>
        Resolve
      </Button>
    );
  }
  if (entry.status === 'transferred') {
    return (
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Reset the transfer of ${name}`}
        onClick={() => actions.reset(entry)}
      >
        Reset
      </Button>
    );
  }
  if (!canTransferNow(entry)) return null;
  if (entry.status === 'failed') {
    return (
      <Button size="sm" aria-label={`Retry the transfer of ${name}`} onClick={() => actions.transfer(entry)}>
        Retry
      </Button>
    );
  }
  return (
    <IconButton
      icon={Send}
      title="Transfer now"
      label={`Transfer ${name} now`}
      onClick={() => actions.transfer(entry)}
    />
  );
}
