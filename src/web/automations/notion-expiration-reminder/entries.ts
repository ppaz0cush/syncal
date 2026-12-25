/** What the entry table shows and in which order. The rules themselves live in the shared `evaluateEntry`. */
import {
  evaluateEntry,
  isTransferable,
  type EntryStatus,
  type EvaluatedEntry,
  type NerConfig,
  type NerEntryList,
  type NerPreview,
  type ReminderOverride,
} from '../../../shared/automations/notion-expiration-reminder';
import { formatDayMonthYear, type LocalDate } from '../../../shared/time';
import { plural, searchable } from '../../lib/format';

/**
 * Evaluates every row with the saved configuration and the overrides that are still being saved, so that a change is
 * visible at once and disappears again when saving fails.
 */
export function evaluateAll(
  list: NerEntryList,
  config: NerConfig,
  unsaved: ReadonlyMap<string, ReminderOverride>,
  today: LocalDate,
  now: number,
): EvaluatedEntry[] {
  const context = { today, now, baseline: config.ignoreExpiredBefore ?? list.baseline, config };
  return list.entries.map((entry) =>
    evaluateEntry(entry, unsaved.get(entry.pageId) ?? entry.override, entry.transfer, context),
  );
}

/** Says what a reset leads to, given the entry as it will be without its transfer. */
export function describeReset(entry: EvaluatedEntry): string {
  switch (entry.status) {
    case 'due':
      return 'Its transfer date has come, so the next run creates a new task.';
    case 'pending':
      return `A new task is created on ${formatDayMonthYear(entry.transferOn!)}, or when you choose “Transfer now”.`;
    case 'excluded':
      return `No new task is created while its status is ${entry.excludedStatus}.`;
    case 'disabled':
      return 'No new task is created while its reminder is disabled.';
    default:
      return 'No new task is created unless you choose “Transfer now”.';
  }
}

// --- Filtering -------------------------------------------------------------------------------------

export interface EntryFilter {
  search: string;
  status: EntryStatus | null;
  showCompleted: boolean;
}

export const NO_FILTER: EntryFilter = { search: '', status: null, showCompleted: false };

/** Completed entries stay hidden unless they are asked for, directly or by filtering for them. */
function isShown(entry: EvaluatedEntry, { status, showCompleted }: Omit<EntryFilter, 'search'>): boolean {
  if (status !== null && entry.status !== status) return false;
  return entry.excludedStatus === null || showCompleted || status === 'excluded';
}

export function filterEntries(entries: EvaluatedEntry[], filter: EntryFilter): EvaluatedEntry[] {
  const terms = searchable(filter.search).split(/\s+/).filter(Boolean);
  return entries.filter((entry) => {
    if (!isShown(entry, filter)) return false;
    if (terms.length === 0) return true;
    const title = searchable(entry.title);
    return terms.every((term) => title.includes(term));
  });
}

/** How many rows each choice of the status filter would show, without the search. */
export function countByStatus(entries: EvaluatedEntry[], showCompleted: boolean): Map<EntryStatus | null, number> {
  const counts = new Map<EntryStatus | null, number>([[null, 0]]);
  for (const entry of entries) {
    if (isShown(entry, { status: null, showCompleted })) counts.set(null, counts.get(null)! + 1);
    if (isShown(entry, { status: entry.status, showCompleted })) {
      counts.set(entry.status, (counts.get(entry.status) ?? 0) + 1);
    }
  }
  return counts;
}

// --- Sorting ---------------------------------------------------------------------------------------

export type SortColumn = 'title' | 'expiresOn' | 'daysRemaining' | 'leadDays' | 'transferOn' | 'status';

/** Null is the default order: what needs attention first, then by expiration date. */
export type EntrySort = { column: SortColumn; descending: boolean } | null;

/** Each click on a column header goes from ascending to descending and back to the default order. */
export function nextSort(sort: EntrySort, column: SortColumn): EntrySort {
  if (sort?.column !== column) return { column, descending: false };
  return sort.descending ? null : { column, descending: true };
}

const statusOrder: EntryStatus[] = [
  'uncertain',
  'failed',
  'in_progress',
  'due',
  'pending',
  'transferred',
  'invalid',
  'skipped',
  'disabled',
  'excluded',
];

/** Rows that need a decision, rows a run handles next, healthy rows, and rows that are out of the game. */
const attention: Record<EntryStatus, number> = {
  uncertain: 0,
  failed: 0,
  in_progress: 1,
  due: 1,
  pending: 2,
  transferred: 2,
  invalid: 3,
  skipped: 4,
  disabled: 4,
  excluded: 5,
};

/** The date shown as next transfer. Null when no transfer is planned. */
export function plannedTransfer(entry: EvaluatedEntry): LocalDate | null {
  return entry.status === 'pending' || entry.status === 'due' || entry.status === 'failed' ? entry.transferOn : null;
}

const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function compare(a: string | number | null, b: string | number | null, descending: boolean): number {
  if (a === b) return 0;
  // Rows without a value come last in both directions.
  if (a === null) return 1;
  if (b === null) return -1;
  const order = typeof a === 'string' && typeof b === 'string' ? byName.compare(a, b) : a < b ? -1 : 1;
  return descending ? -order : order;
}

const values: Record<SortColumn, (entry: EvaluatedEntry) => string | number | null> = {
  title: (entry) => entry.title,
  expiresOn: (entry) => entry.expiresOn,
  daysRemaining: (entry) => entry.daysRemaining,
  leadDays: (entry) => entry.leadDays,
  transferOn: plannedTransfer,
  status: (entry) => statusOrder.indexOf(entry.status),
};

export function sortEntries(entries: EvaluatedEntry[], sort: EntrySort): EvaluatedEntry[] {
  const primary = sort ? values[sort.column] : (entry: EvaluatedEntry) => attention[entry.status];
  const descending = sort?.descending ?? false;
  return entries.toSorted(
    (a, b) =>
      compare(primary(a), primary(b), descending) ||
      compare(a.expiresOn, b.expiresOn, false) ||
      byName.compare(a.title, b.title),
  );
}

// --- Preview ---------------------------------------------------------------------------------------

/** All tasks that are due, including those a single run cannot create because of its limit. */
export function countPlannedTasks(preview: NerPreview): number {
  const due = preview.entries.filter((entry) => isTransferable(entry, preview.today)).length;
  return Math.max(due, preview.tasks.length);
}

// --- Texts -----------------------------------------------------------------------------------------

export function describeLeadDays(days: number): string {
  return days === 0 ? 'Same day' : `${plural(days, 'day')} before`;
}

export function describeRemaining(days: number): string {
  if (days === 0) return 'Today';
  return days < 0 ? `${plural(-days, 'day')} overdue` : plural(days, 'day');
}
