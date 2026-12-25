import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NerEntryList } from '../../src/shared/automations/notion-expiration-reminder';
import { toExpirationDate } from '../../src/worker/automations/notion-expiration-reminder/entries';
import { json, PROPERTY_IDS } from '../integrations/fake-services';
import { Scenario } from './scenario';

let s: Scenario;
beforeEach(() => {
  s = new Scenario('2027-01-03');
});
afterEach(() => vi.unstubAllGlobals());

const byTitle = ({ entries }: NerEntryList) => Object.fromEntries(entries.map((entry) => [entry.title, entry]));

describe('expiration date', () => {
  it.each([
    ['a day', { start: '2027-01-10' }, '2027-01-10'],
    ['a range, by its end', { start: '2027-01-10', end: '2027-02-01' }, '2027-02-01'],
    ['the last minute of a day in Vietnam', { start: '2027-01-10T16:59:00.000Z' }, '2027-01-10'],
    ['midnight in Vietnam', { start: '2027-01-10T17:00:00.000Z' }, '2027-01-11'],
    ['an offset', { start: '2027-01-10T23:30:00.000-05:00' }, '2027-01-11'],
    ['a range of times', { start: '2027-01-10T08:00:00.000+07:00', end: '2027-01-12T01:00:00.000+07:00' }, '2027-01-12'],
    ['a wall clock time in another zone', { start: '2027-01-10T20:00:00.000', timeZone: 'America/New_York' }, '2027-01-11'],
    ['an impossible day', { start: '2027-02-30' }, null],
    ['an impossible day with a time', { start: '2027-02-30T10:00:00Z' }, null],
    ['text', { start: 'next week' }, null],
    ['an unknown zone', { start: '2027-01-10T20:00:00', timeZone: 'Mars/Base' }, null],
  ])('reads %s', (_, date, expected) => {
    expect(toExpirationDate({ end: null, timeZone: null, ...date }, 'Asia/Ho_Chi_Minh')).toBe(expected);
  });
});

describe('reading Notion', () => {
  it.each(['date', 'formula', 'rollup'] as const)('uses a %s property', async (type) => {
    s.notion.expirationType = type;
    s.entry('Domain', '2027-01-10');
    s.entry('Undated', null);
    expect(byTitle(await s.list())).toMatchObject({
      Domain: { expiresOn: '2027-01-10', status: 'due' },
      Undated: { expiresOn: null, expirationIssue: 'missing', status: 'invalid', reason: 'No expiration date' },
    });
    // Notion cannot filter computed dates reliably, so a run has to read everything.
    await s.run();
    expect(s.titles()).toEqual(['Domain — Expires 10/01/2027']);
    const last = s.services.requests.findLast(({ route }) => route.endsWith('/query'))!;
    expect(last.body.filter !== undefined).toBe(type === 'date');
  });

  it.each(['status', 'select', 'multi_select'] as const)('excludes by a %s property', async (type) => {
    s.notion.statusType = type;
    s.entry('Finished', '2027-01-10', 'Done');
    s.entry('Open', '2027-01-10', 'Active');
    s.entry('Blank', '2027-01-10');
    expect(byTitle(await s.list())).toMatchObject({
      Finished: { status: 'excluded', excludedStatus: 'Done' },
      Open: { status: 'due' },
      Blank: { status: 'due' },
    });
  });

  it('shows entries without a title or with an unreadable date', async () => {
    s.entry('', '2027-01-10');
    s.entry('Broken', { start: 'someday' });
    expect(byTitle(await s.list())).toMatchObject({
      Untitled: { status: 'due' },
      Broken: { status: 'invalid', expirationIssue: 'invalid', reason: 'Expiration date cannot be read' },
    });
  });

  it('reads the right properties after they were renamed', async () => {
    s.entry('Domain', '2027-01-10');
    s.entry('Finished', '2027-01-10', 'Done');
    s.notion.names = { expiration: 'Valid until', status: 'State' };
    await s.run();
    expect(s.titles()).toEqual(['Domain — Expires 10/01/2027']);
  });

  it.each([
    ['expiration', 'The expiration date property "Expired" no longer exists'],
    ['status', 'The status property "Status" no longer exists'],
  ] as const)('stops with a clear message when the %s property was deleted', async (role, message) => {
    s.entry('Domain', '2027-01-10');
    s.notion.names[role] = null;
    await expect(s.run()).rejects.toMatchObject({ code: 'property_missing', message: expect.stringContaining(message) });
    expect(s.ticktick.tasks).toEqual([]);
  });

  it('stops when the database is no longer shared', async () => {
    s.notion.dataSources = [];
    await expect(s.run()).rejects.toMatchObject({ code: 'data_source_unavailable' });
  });

  it('creates nothing when Notion leaves out the status, instead of treating completed entries as open', async () => {
    s.entry('Finished', '2027-01-10', 'Done');
    s.services.intercept(/query$/, async (normal) => {
      const body = (await normal().json()) as any;
      for (const page of body.results) delete page.properties.Status;
      return json(body);
    });
    await expect(s.run()).rejects.toMatchObject({ code: 'status_unreadable' });
    expect(s.ticktick.tasks).toEqual([]);
  });

  it('describes which properties can be chosen', async () => {
    s.notion.expirationType = 'rollup';
    const { properties } = await s.action('describeDataSource', {
      connectionId: s.config.notionConnectionId,
      dataSourceId: s.config.dataSource!.id,
    });
    const usable = (flag: string) => properties.filter((property: any) => property[flag]).map(({ id }: any) => id);
    expect(usable('canBeExpiration')).toEqual([PROPERTY_IDS.expiration]);
    expect(usable('canBeStatus')).toEqual([PROPERTY_IDS.status]);
  });
});

describe('large databases', () => {
  it('limits the table to 3,000 entries but still includes and previews everything that is due', async () => {
    // The due entry is far down in every order: 3,050 entries expire later and were created later.
    s.entry('Domain', '2027-01-05');
    for (let i = 0; i < 3050; i++) s.entry(`Later ${i}`, '2030-01-01');
    const preview = await s.preview();
    expect(preview.truncated).toBe(true);
    expect(preview.entries).toHaveLength(3000);
    expect(preview.tasks.map(({ task }) => task.title)).toEqual(['Domain — Expires 05/01/2027']);
    expect((await s.run()).summary).toBe('1 task created');
  });
});
