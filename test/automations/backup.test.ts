import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notionExpirationReminder } from '../../src/worker/automations/notion-expiration-reminder';
import { Scenario } from './scenario';

let s: Scenario;
beforeEach(() => {
  s = new Scenario('2027-01-03');
});
afterEach(() => vi.unstubAllGlobals());

const exportFrom = async (scenario: Scenario): Promise<any> =>
  JSON.parse(JSON.stringify(await notionExpirationReminder.exportData!(scenario.context())));
const importInto = (scenario: Scenario, data: unknown, dryRun = false) =>
  notionExpirationReminder.importData!(scenario.context(), data, { dryRun });

const [A, B, C] = ['a', 'b', 'c'].map((letter) => letter.repeat(32)) as [string, string, string];

async function backup() {
  await s.setLead(A, 30);
  await s.action('setOverride', { pageId: B, override: { mode: 'disabled' } });
  await s.run();
  return exportFrom(s);
}

it('restores everything into an empty installation', async () => {
  const data = await backup();
  const restored = new Scenario('2027-02-01');
  await importInto(restored, data);
  expect(await exportFrom(restored)).toEqual(data);
  expect((await restored.list()).baseline).toBe('2027-01-03');
});

it('writes nothing in a dry run, but reports the same changes', async () => {
  const data = await backup();
  const restored = new Scenario('2027-02-01');
  const planned = await importInto(restored, data, true);
  expect(planned.changes).toEqual(['2 reminder settings added', 'Entries that expired before 03/01/2027 are ignored']);
  expect(await exportFrom(restored)).toEqual({ version: 1, overrides: [], baseline: null });
  expect(await importInto(restored, data)).toEqual(planned);
  expect((await importInto(restored, data)).changes).toEqual([]);
});

it('merges: the file wins, and what only exists here stays', async () => {
  const data = await backup();
  await s.setLead(A, 5);
  await s.setLead(C, 9);
  expect((await importInto(s, data)).changes).toEqual(['1 reminder setting replaced']);
  expect((await exportFrom(s)).overrides).toEqual([
    { pageId: A, mode: 'days', days: 30 },
    { pageId: B, mode: 'disabled' },
    { pageId: C, mode: 'days', days: 9 },
  ]);
});

describe('first-use date', () => {
  it('keeps the earlier one, so that no entry is missed', async () => {
    const data = await backup();
    s.state = {};
    s.goTo('2027-02-01');
    await s.run();
    await importInto(s, data);
    expect((await s.list()).baseline).toBe('2027-01-03');
    data.baseline.date = '2027-01-20';
    expect((await importInto(s, data)).changes).toEqual([]);
    expect((await s.list()).baseline).toBe('2027-01-03');
  });

  it('is not taken over from another database', async () => {
    const data = await backup();
    data.baseline = { ...data.baseline, dataSourceId: 'other', date: '2020-01-01' };
    const { changes, warnings } = await importInto(s, data);
    expect(changes).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect((await s.list()).baseline).toBe('2027-01-03');
  });
});

it.each([
  ['nothing', undefined],
  ['a newer version', { version: 2, overrides: [], baseline: null }],
  ['an invalid lead', { version: 1, overrides: [{ pageId: A, mode: 'days', days: -1 }], baseline: null }],
  [
    'an invalid date after valid settings',
    {
      version: 1,
      overrides: [{ pageId: A, mode: 'disabled' }],
      baseline: { date: '2027-02-30', dataSourceId: 'x', expirationPropertyId: 'y' },
    },
  ],
])('refuses %s and changes nothing', async (_, data) => {
  await expect(importInto(s, data)).rejects.toMatchObject({ code: 'invalid_input' });
  expect(await exportFrom(s)).toEqual({ version: 1, overrides: [], baseline: null });
});
