import { describe, expect, it } from 'vitest';
import {
  NER_DEFAULT_CONFIG,
  type EvaluatedEntry,
  type NerConfig,
  type NerEntryList,
  type ReminderOverride,
  type TransferRecord,
} from '../../../src/shared/automations/notion-expiration-reminder';
import {
  countByStatus,
  evaluateAll,
  filterEntries,
  nextSort,
  NO_FILTER,
  sortEntries,
  type EntrySort,
} from '../../../src/web/automations/notion-expiration-reminder/entries';

const today = '2027-01-10';
const config: NerConfig = { ...NER_DEFAULT_CONFIG, excludedStatuses: ['Done'], defaultLeadDays: 7 };

interface Row {
  title: string;
  expiresOn: string | null;
  statuses?: string[];
  override?: ReminderOverride;
  transfer?: TransferRecord;
}

function list(rows: Row[]): NerEntryList {
  return {
    today,
    baseline: '2027-01-01',
    fetchedAt: 0,
    truncated: false,
    unresolved: [],
    // Only what evaluateAll reads. The rest is computed by it.
    entries: rows.map(({ title, expiresOn, statuses = [], override = { mode: 'default' }, transfer = null }) => ({
      pageId: title,
      title,
      url: 'https://example.com',
      expiresOn,
      expirationIssue: expiresOn === null ? 'missing' : null,
      statuses,
      override,
      transfer,
    })) as EvaluatedEntry[],
  };
}

const evaluate = (rows: Row[], unsaved = new Map<string, ReminderOverride>(), current = config) =>
  evaluateAll(list(rows), current, unsaved, today, 0);
const titles = (entries: EvaluatedEntry[]) => entries.map((entry) => entry.title);

describe('evaluateAll', () => {
  const rows: Row[] = [
    { title: 'Inherits', expiresOn: '2027-01-20' },
    { title: 'Own setting', expiresOn: '2027-01-20', override: { mode: 'days', days: 3 } },
  ];

  it('applies a new default only to rows that inherit it', () => {
    const entries = evaluate(rows, undefined, { ...config, defaultLeadDays: 14 });
    expect(entries.map((entry) => entry.transferOn)).toEqual(['2027-01-06', '2027-01-17']);
    expect(entries.map((entry) => entry.status)).toEqual(['due', 'pending']);
  });

  it('shows changes that are still being saved without changing the loaded list', () => {
    const unsaved = new Map<string, ReminderOverride>([['Own setting', { mode: 'disabled' }]]);
    expect(evaluate(rows, unsaved)[1]!.status).toBe('disabled');
    expect(evaluate(rows)[1]!.status).toBe('pending');
  });
});

const mixed: Row[] = [
  { title: 'Pending late', expiresOn: '2027-05-01' },
  { title: 'Completed', expiresOn: '2027-01-02', statuses: ['done'] },
  { title: 'Undated', expiresOn: null },
  { title: 'Due', expiresOn: '2027-01-12' },
  { title: 'Failed', expiresOn: '2027-01-15', transfer: { state: 'failed', at: 0 } },
  { title: 'Pending soon', expiresOn: '2027-02-01' },
  { title: 'Unconfirmed', expiresOn: '2027-03-01', transfer: { state: 'uncertain', at: 0 } },
  { title: 'Completed and transferred', expiresOn: '2027-01-11', statuses: ['Done'], transfer: { state: 'transferred', at: 0 } },
];

describe('filterEntries', () => {
  const entries = evaluate(mixed);

  it('hides completed entries whatever their transfer status is', () => {
    expect(titles(filterEntries(entries, NO_FILTER))).not.toContain('Completed and transferred');
    expect(filterEntries(entries, { ...NO_FILTER, showCompleted: true })).toHaveLength(mixed.length);
  });

  it('shows excluded entries when they are asked for by status', () => {
    expect(titles(filterEntries(entries, { ...NO_FILTER, status: 'excluded' }))).toEqual(['Completed']);
  });

  it('searches all words without case and diacritics', () => {
    const named = evaluate([
      { title: 'Bảo hiểm ô tô', expiresOn: '2027-02-01' },
      { title: 'Đăng ký tên miền', expiresOn: '2027-02-01' },
    ]);
    expect(titles(filterEntries(named, { ...NO_FILTER, search: ' OTO  bao ' }))).toEqual([]);
    expect(titles(filterEntries(named, { ...NO_FILTER, search: ' HIEM  bao ' }))).toEqual(['Bảo hiểm ô tô']);
    expect(titles(filterEntries(named, { ...NO_FILTER, search: 'dang ky' }))).toEqual(['Đăng ký tên miền']);
  });

  it('counts exactly the rows each status shows', () => {
    for (const showCompleted of [false, true]) {
      for (const [status, count] of countByStatus(entries, showCompleted)) {
        expect(filterEntries(entries, { search: '', status, showCompleted }), String(status)).toHaveLength(count);
      }
    }
  });
});

describe('sortEntries', () => {
  const entries = evaluate(mixed);

  it('starts with what needs attention, then goes by expiration', () => {
    expect(titles(sortEntries(entries, null))).toEqual([
      'Failed',
      'Unconfirmed',
      'Due',
      'Completed and transferred',
      'Pending soon',
      'Pending late',
      'Undated',
      'Completed',
    ]);
  });

  it('keeps rows without a value last in both directions', () => {
    for (const descending of [false, true]) {
      expect(titles(sortEntries(entries, { column: 'expiresOn', descending })).at(-1)).toBe('Undated');
    }
  });

  it('sorts names naturally', () => {
    const named = evaluate(['Item 10', 'item 2', 'Écran'].map((title) => ({ title, expiresOn: '2027-02-01' })));
    expect(titles(sortEntries(named, { column: 'title', descending: false }))).toEqual(['Écran', 'item 2', 'Item 10']);
  });

  it('returns to the default order with the third click', () => {
    let sort: EntrySort = nextSort(null, 'title');
    expect(sort).toEqual({ column: 'title', descending: false });
    sort = nextSort(sort, 'title');
    expect(sort).toEqual({ column: 'title', descending: true });
    expect(nextSort(sort, 'title')).toBeNull();
    expect(nextSort(sort, 'status')).toEqual({ column: 'status', descending: false });
  });
});
