import { describe, expect, it } from 'vitest';
import {
  buildTask,
  canTransferNow,
  evaluateEntry,
  isTransferable,
  matchesTask,
  transferKey,
  type NerEntry,
  type ReminderOverride,
  type TransferRecord,
} from '../../src/shared/automations/notion-expiration-reminder';

const NOW = Date.parse('2027-01-03T00:00:00Z');
const entry: NerEntry = {
  pageId: '1f0a0000-0000-4000-8000-00000000000A',
  title: 'GitHub Student Pack',
  url: 'https://www.notion.so/1f0a0000000040008000000000000000',
  expiresOn: '2027-01-10',
  expirationIssue: null,
  statuses: ['Active'],
};

function evaluate(
  options: {
    entry?: Partial<NerEntry>;
    override?: ReminderOverride;
    transfer?: TransferRecord;
    today?: string;
    baseline?: string;
  } = {},
) {
  return evaluateEntry(
    { ...entry, ...options.entry },
    options.override ?? { mode: 'default' },
    options.transfer ?? null,
    {
      today: options.today ?? '2027-01-03',
      now: NOW,
      baseline: options.baseline ?? '2027-01-01',
      config: { defaultLeadDays: 1, excludedStatuses: ['Done', 'Cancelled'] },
    },
  );
}

describe('evaluateEntry', () => {
  it.each([
    ['default, one day before', { mode: 'default' }, '2027-01-09'],
    ['same day', { mode: 'days', days: 0 }, '2027-01-10'],
    ['seven days before', { mode: 'days', days: 7 }, '2027-01-03'],
    ['custom, across a year boundary', { mode: 'days', days: 45 }, '2026-11-26'],
  ] as const)('becomes due on the transfer date: %s', (_name, override, transferOn) => {
    const onTheDay = evaluate({ override, today: transferOn });
    expect(onTheDay).toMatchObject({ transferOn, status: 'due' });
    const dayBefore = new Date(Date.parse(transferOn) - 86_400_000).toISOString().slice(0, 10);
    expect(evaluate({ override, today: dayBefore }).status).toBe('pending');
  });

  it('stays due after a missed run, even when the entry is overdue', () => {
    expect(evaluate({ today: '2027-01-12' })).toMatchObject({ status: 'due', daysRemaining: -2 });
  });

  it('skips entries that expired before the baseline, but not on it', () => {
    expect(evaluate({ today: '2027-01-12', baseline: '2027-01-11' }).status).toBe('skipped');
    expect(evaluate({ today: '2027-01-12', baseline: '2027-01-10' }).status).toBe('due');
  });

  it('explains why other entries are not transferred', () => {
    expect(evaluate({ override: { mode: 'disabled' } })).toMatchObject({ status: 'disabled', transferOn: null });
    expect(evaluate({ entry: { statuses: [' done '] } })).toMatchObject({ status: 'excluded', excludedStatus: ' done ' });
    expect(evaluate({ entry: { expiresOn: null, expirationIssue: 'missing' } }).reason).toBe('No expiration date');
    expect(evaluate({ entry: { expiresOn: null, expirationIssue: 'invalid' } }).status).toBe('invalid');
  });

  it('keeps a transferred entry transferred whatever its settings are, and still reports its excluded status', () => {
    const transfer: TransferRecord = { state: 'transferred', at: NOW, createdOn: '2027-01-03' };
    for (const override of [{ mode: 'days', days: 30 }, { mode: 'disabled' }] as const) {
      const result = evaluate({ transfer, override, entry: { statuses: ['Done'] } });
      expect(result).toMatchObject({ status: 'transferred', excludedStatus: 'Done' });
      expect(isTransferable(result, '2027-01-10') || canTransferNow(result)).toBe(false);
    }
  });

  it('never offers an unresolved transfer for another attempt', () => {
    const active = evaluate({ transfer: { state: 'in_progress', at: NOW, verifyAfter: NOW + 1 } });
    const abandoned = evaluate({ transfer: { state: 'in_progress', at: NOW, verifyAfter: NOW } });
    const uncertain = evaluate({ transfer: { state: 'uncertain', at: NOW, verifyAfter: NOW + 1 } });
    expect([active.status, abandoned.status, uncertain.status]).toEqual(['in_progress', 'uncertain', 'uncertain']);
    for (const result of [active, abandoned, uncertain]) {
      expect(isTransferable(result, '2027-01-10') || canTransferNow(result)).toBe(false);
    }
  });

  it('retries a failed transfer only from its transfer date on, unless requested by the user', () => {
    const failed = evaluate({ transfer: { state: 'failed', at: NOW } });
    expect(failed.status).toBe('failed');
    expect(isTransferable(failed, '2027-01-08')).toBe(false);
    expect(isTransferable(failed, '2027-01-09')).toBe(true);
    expect(canTransferNow(failed)).toBe(true);
  });
});

describe('task contents', () => {
  it('matches the specified example', () => {
    expect(buildTask(entry, '2027-01-10', '2027-01-03')).toEqual({
      title: 'GitHub Student Pack — Expires 10/01/2027',
      dueDate: '2027-01-03',
      content: `Original expiration date: 10/01/2027\nNotion: ${entry.url}`,
    });
  });

  it('recognises its own tasks by entry and expiration cycle', () => {
    const { content } = buildTask(entry, '2027-01-10', '2027-01-03');
    expect(matchesTask(`${content}\nmy note`, entry.url, '2027-01-10')).toBe(true);
    expect(matchesTask(content, entry.url, '2028-01-10')).toBe(false);
    expect(matchesTask(content, 'https://www.notion.so/other', '2027-01-10')).toBe(false);
  });

  it('identifies a cycle independently of name and page id format', () => {
    expect(transferKey(entry.pageId, '2027-01-10')).toBe('1f0a000000004000800000000000000a:2027-01-10');
    expect(transferKey('1f0a000000004000800000000000000a', '2027-01-10')).toBe(transferKey(entry.pageId, '2027-01-10'));
  });
});
