import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openRequests } from '../../src/worker/automations/notion-expiration-reminder/requests';
import { SETTLE_MS } from '../../src/worker/platform/effects';
import { answerLost, failure, json, TICKTICK_TOKEN, timeout } from '../integrations/fake-services';
import { Scenario } from './scenario';

const CREATE = 'POST ticktick/task';

let s: Scenario;
beforeEach(() => {
  s = new Scenario('2027-01-03');
});
afterEach(() => vi.unstubAllGlobals());

describe('creating tasks', () => {
  it('sends exactly the task of the documented example', async () => {
    const id = s.entry('GitHub Student Pack', '2027-01-10');
    const url = s.notion.urlOf(s.page(id));
    const report = await s.run();

    expect(s.services.bodies(CREATE)).toEqual([
      {
        title: 'GitHub Student Pack — Expires 10/01/2027',
        content: `Original expiration date: 10/01/2027\nNotion: ${url}`,
        isAllDay: true,
        startDate: '2027-01-03T00:00:00+0700',
        dueDate: '2027-01-03T00:00:00+0700',
        timeZone: 'Asia/Ho_Chi_Minh',
      },
    ]);
    expect(report).toMatchObject({ summary: '1 task created', items: [{ key: id, status: 'success', url }] });
    expect(report.followUp).toBeUndefined();
  });

  it.each([
    [0, '2027-01-03', '2027-01-04'],
    [1, '2027-01-04', '2027-01-05'],
    [7, '2027-01-10', '2027-01-11'],
    [45, '2027-02-17', '2027-02-18'],
  ])('transfers %i days before the expiration, but not earlier', async (lead, due, pending) => {
    s.config.defaultLeadDays = lead;
    s.entry('Due', due);
    s.entry('Pending', pending);
    await s.run();
    expect(s.titles()).toEqual([expect.stringMatching(/^Due /)]);
  });

  it('uses the calendar day in Vietnam on both sides of midnight', async () => {
    s.config.defaultLeadDays = 0;
    s.entry('Domain', '2027-01-04');
    s.goTo('2027-01-03', '23:59');
    expect((await s.run()).summary).toBe('Nothing to transfer');
    // 17:00 on the previous day in UTC.
    s.goTo('2027-01-04', '00:00');
    await s.run();
    expect(s.services.bodies(CREATE)).toEqual([expect.objectContaining({ dueDate: '2027-01-04T00:00:00+0700' })]);
  });

  it('dates a task on the day it is created when the run crosses midnight', async () => {
    s.goTo('2027-01-03', '23:59');
    s.entry('First', '2027-01-09');
    s.entry('Second', '2027-01-10');
    s.services.intercept(/^GET ticktick\/project\/.*task/, (normal) => {
      s.goTo('2027-01-04', '00:01');
      return normal();
    });
    const { items } = await s.run();
    expect(s.services.bodies(CREATE).map(({ dueDate }) => dueDate)).toEqual([
      '2027-01-03T00:00:00+0700',
      '2027-01-04T00:00:00+0700',
    ]);
    expect(items.map(({ message }) => message)).toEqual([
      'Expires 09/01/2027. Task created, due 03/01/2027.',
      'Expires 10/01/2027. Task created, due 04/01/2027.',
    ]);
  });

  it('ignores disabled, completed, cancelled and undated entries', async () => {
    const disabled = s.entry('Disabled', '2027-01-05');
    await s.action('setOverride', { pageId: disabled, override: { mode: 'disabled' } });
    s.entry('Completed', '2027-01-05', 'Done');
    s.entry('Cancelled', '2027-01-05', 'Cancelled');
    s.entry('Undated', null);
    s.entry('Active', '2027-01-05', 'Active');
    await s.run();
    expect(s.titles()).toEqual(['Active — Expires 05/01/2027']);
  });

  it('reads far enough ahead for an entry with a longer lead than the default', async () => {
    const id = s.entry('Passport', '2027-06-01');
    await s.setLead(id, 180);
    await s.run();
    expect(s.titles()).toEqual(['Passport — Expires 01/06/2027']);
  });

  it('catches up on days without a run', async () => {
    s.entry('Domain', '2027-01-20');
    await s.run();
    s.goTo('2027-01-25');
    await s.run();
    expect(s.services.bodies(CREATE)).toEqual([expect.objectContaining({ dueDate: '2027-01-25T00:00:00+0700' })]);
  });

  it('warns about a task that TickTick stored differently, without repeating it', async () => {
    s.entry('Domain', '2027-01-05');
    s.entry('Hosting', '2027-01-06');
    s.services.intercept(/^GET ticktick\/project\/.*task/, (normal) => {
      Object.assign(s.ticktick.tasks[0]!, { dueDate: '2027-01-01T17:00:00.000+0000' });
      return normal();
    }, 1);
    s.services.intercept(/^GET ticktick\/project\/.*task/, failure(500));
    const { items, summary } = await s.run();
    expect(items[0]).toMatchObject({ status: 'success', message: expect.stringContaining('another due date') });
    expect(items[1]).toMatchObject({ status: 'success', message: expect.stringContaining('could not be read back') });
    expect(summary).toBe('2 tasks created');
    expect(s.services.routes(/^POST ticktick\/task$/)).toHaveLength(2);
  });
});

describe('one task per entry and expiration date', () => {
  beforeEach(() => {
    s.entry('Domain', '2027-01-05');
  });
  const page = () => s.notion.pages[0]!;

  it('creates nothing in later runs, even if the task was deleted or completed', async () => {
    await s.run();
    s.ticktick.tasks = [];
    s.goTo('2027-01-04');
    expect((await s.run()).summary).toBe('Nothing to transfer');
    expect(s.ticktick.tasks).toEqual([]);
  });

  it('creates one task when several runs overlap', async () => {
    s.services.intercept(CREATE, async (normal) => {
      await scheduler.wait(20);
      return normal();
    });
    await Promise.all([s.run(), s.run(), s.run()]);
    expect(s.ticktick.tasks).toHaveLength(1);
  });

  it('creates another one after a renewal', async () => {
    await s.run();
    page().expires = '2028-01-05';
    expect((await s.run()).summary).toBe('Nothing to transfer');
    s.goTo('2027-12-30');
    await s.run();
    expect(s.titles()).toEqual(['Domain — Expires 05/01/2027', 'Domain — Expires 05/01/2028']);
  });

  it('does not create another one after renaming the entry or changing its reminder', async () => {
    const id = page().id;
    await s.run();
    page().title = 'Renamed';
    await s.setLead(id, 30);
    s.config.defaultLeadDays = 60;
    expect((await s.run()).summary).toBe('Nothing to transfer');
    expect(s.ticktick.tasks).toHaveLength(1);
  });
});

describe('historical entries', () => {
  it('skips what expired before the first use, including the day before', async () => {
    s.entry('Years ago', '2024-05-01');
    s.entry('Yesterday', '2027-01-02');
    s.entry('Today', '2027-01-03');
    await s.run();
    expect(s.titles()).toEqual(['Today — Expires 03/01/2027']);
  });

  it('still transfers what expired after the first use', async () => {
    await s.run();
    s.entry('Added late', '2027-01-04');
    s.goTo('2027-01-20');
    await s.run();
    expect(s.titles()).toEqual(['Added late — Expires 04/01/2027']);
  });

  it.each([
    [
      'data source',
      () => {
        s.notion.dataSources.push({ id: 'other-source', name: 'Other' });
        return { dataSource: { id: 'other-source', name: 'Other' } };
      },
    ],
    [
      'property',
      () => {
        s.notion.expirationId = 'other';
        return { expirationProperty: { id: 'other', name: 'Expired' } };
      },
    ],
  ])('starts over with another %s, so that nothing old is created', async (_, change) => {
    await s.run();
    s.goTo('2027-03-01');
    s.entry('Old entry', '2027-02-01');
    s.config = { ...s.config, ...change() };
    expect((await s.run()).summary).toBe('Nothing to transfer');
    expect(s.ticktick.tasks).toEqual([]);
  });

  it('follows the date chosen by the user', async () => {
    s.config.ignoreExpiredBefore = '2026-12-01';
    s.entry('Before', '2026-11-30');
    s.entry('After', '2026-12-01');
    await s.run();
    expect(s.titles()).toEqual(['After — Expires 01/12/2026']);
  });
});

describe('limits', () => {
  it('transfers 15 entries per run, oldest expiration first, and continues', async () => {
    for (let day = 9; day >= 1; day--) {
      s.entry(`A${day}`, `2027-01-0${day}`);
      s.entry(`B${day}`, `2027-01-0${day}`);
    }
    s.config.ignoreExpiredBefore = '2027-01-01';
    const first = await s.run();
    expect(first.summary).toBe('15 tasks created. 3 still to be transferred.');
    expect(first.followUp).toEqual({ kind: 'continue' });
    const dates = s.titles().map((title) => title.slice(-10, -8));
    expect(dates).toEqual(dates.toSorted());

    const second = await s.run(undefined, 'follow_up');
    expect(second.summary).toBe('3 tasks created');
    expect(second.followUp).toBeUndefined();
    expect(new Set(s.titles()).size).toBe(18);
  });

  it('does not let entries that always fail block the others', async () => {
    for (let i = 0; i < 15; i++) s.entry(`Rejected ${i}`, '2027-01-04');
    s.entry('Good', '2027-01-08');
    s.services.intercept(CREATE, (normal, { body }) => (body.title.startsWith('Rejected') ? failure(400)() : normal()));
    const first = await s.run();
    expect(first).toMatchObject({ summary: '15 failed. 1 still to be transferred.', followUp: { kind: 'continue' } });
    const second = await s.run(undefined, 'follow_up');
    expect(s.titles()).toEqual(['Good — Expires 08/01/2027']);
    // One failed entry is left over. It is tried once more, and then waits for the next regular run.
    expect(second.followUp).toEqual({ kind: 'continue' });
    expect((await s.run(undefined, 'follow_up')).followUp).toBeUndefined();
  });

  it('stops before the external requests run out and continues later', async () => {
    for (let i = 1; i <= 5; i++) s.entry(`Entry ${i}`, `2027-01-0${i + 2}`);
    // Two reads from Notion, then two requests per task.
    s.calls = 7;
    const first = await s.run();
    expect(first.summary).toBe('2 tasks created. 3 still to be transferred.');
    expect(first.followUp).toEqual({ kind: 'continue' });
    expect(first.items.every(({ status }) => status === 'success')).toBe(true);
    await s.run(undefined, 'follow_up');
    await s.run(undefined, 'follow_up');
    expect(s.titles().map((title) => title.slice(0, 7))).toEqual(['Entry 1', 'Entry 2', 'Entry 3', 'Entry 4', 'Entry 5']);
  });

  it('does not continue endlessly when not even one transfer fits', async () => {
    s.entry('Domain', '2027-01-05');
    s.calls = 3;
    expect((await s.run()).followUp).toEqual({ kind: 'verify', notBefore: s.now + SETTLE_MS });
  });

  it('says so when Notion does not return every entry', async () => {
    for (let i = 0; i < 3; i++) s.entry(`Entry ${i}`, '2027-01-05');
    s.notion.queryCap = 2;
    expect((await s.run()).summary).toContain('Not every entry was checked');
  });
});

describe('failures', () => {
  beforeEach(() => {
    s.entry('First', '2027-01-04');
    s.entry('Second', '2027-01-05');
    s.entry('Third', '2027-01-06');
  });

  it.each([401, 403])('stops after a %i from TickTick and leaves the other entries due', async (status) => {
    s.services.intercept(CREATE, failure(status), 1);
    const report = await s.run();
    expect(report).toMatchObject({ status: 'failed', items: [], error: { code: expect.stringContaining('ticktick') } });
    expect(report.followUp).toBeUndefined();
    expect(s.services.routes(/^POST ticktick\/task$/)).toHaveLength(1);
    expect((await s.preview()).tasks).toHaveLength(3);

    expect((await s.run()).summary).toBe('3 tasks created');
  });

  it('is partial when TickTick rejects the token halfway', async () => {
    s.services.intercept(CREATE, (normal) => normal(), 1);
    s.services.intercept(CREATE, failure(401));
    expect(await s.run()).toMatchObject({ status: 'partial', items: [{ title: 'First', status: 'success' }] });
  });

  it.each([
    ['no particular pause', {}, SETTLE_MS],
    ['30 minutes', { 'retry-after': '1800' }, 30 * 60_000],
  ])('stops when TickTick asks for a pause, and continues by itself after %s', async (_, headers, pause) => {
    s.services.intercept(CREATE, answerLost, 1);
    s.services.intercept(CREATE, () => new Response('{}', { status: 429, headers }));
    const report = await s.run();
    expect(report).toMatchObject({ error: { code: 'ticktick_rate_limited' }, items: [{ title: 'First' }] });
    expect(s.services.routes(/^POST ticktick\/task$/)).toHaveLength(2);
    expect(report.followUp).toEqual({ kind: 'verify', notBefore: s.now + pause });

    s.services.clearInterceptors();
    s.now += pause;
    expect((await s.run(undefined, 'follow_up')).summary).toBe('2 tasks created, 1 task from an earlier run confirmed');
  });

  it('continues with the other entries when TickTick refuses one', async () => {
    s.services.intercept(CREATE, failure(400), 1);
    const report = await s.run();
    expect(report.summary).toBe('2 tasks created, 1 failed');
    expect(report.items[0]).toMatchObject({ title: 'First', status: 'failed' });
    expect(s.titles()).toHaveLength(2);
  });

  it('creates nothing when Notion cannot be read', async () => {
    s.services.intercept(/query$/, failure(503));
    await expect(s.run()).rejects.toMatchObject({ code: 'notion_unavailable' });
    expect(s.services.routes(/ticktick/)).toEqual([]);
  });

  it('never shows or stores the token that TickTick repeats', async () => {
    s.connections.set('ticktick-connection', { integrationId: 'ticktick', token: 'tp_revoked_secret' });
    const report = await s.run();
    const everything = JSON.stringify([report, s.connectionErrors, await s.stored(), s.state]);
    expect(report.error?.code).toBe('ticktick_auth');
    expect(everything).not.toContain('tp_revoked_secret');
    expect(everything).not.toContain('Invalid access token');
    expect(JSON.stringify(await s.stored())).not.toContain(TICKTICK_TOKEN);
  });

  it('does not run with an incomplete configuration', async () => {
    s.config = { ...s.config, tickTickConnectionId: null };
    await expect(s.run()).rejects.toMatchObject({ code: 'not_ready' });
    expect(s.services.requests).toEqual([]);
  });
});

describe('chosen entries', () => {
  it('transfers them before their date and explains why others are skipped', async () => {
    const pending = s.entry('Pending', '2027-08-01');
    const old = s.entry('Old', '2020-01-01');
    const done = s.entry('Completed', '2027-08-01', 'Done');
    const undated = s.entry('Undated', null);
    s.entry('Due but not chosen', '2027-01-04');
    const report = await s.run({ pageIds: [pending, old, done, undated, 'f'.repeat(32)] });
    expect(s.titles()).toEqual(['Old — Expires 01/01/2020', 'Pending — Expires 01/08/2027']);
    expect(report.summary).toBe('2 tasks created, 3 skipped');
    expect(report.items.filter(({ status }) => status === 'skipped')).toMatchObject([
      { key: done, message: 'Its status is excluded, or it is no longer in the Notion database.' },
      { key: undated, message: 'No expiration date' },
      { key: 'f'.repeat(32), message: 'Its status is excluded, or it is no longer in the Notion database.' },
    ]);
    s.config.excludedStatuses = [];
    expect((await s.run({ pageIds: ['f'.repeat(32)] })).items).toMatchObject([
      { message: 'It is no longer in the Notion database.' },
    ]);
  });

  it('accepts ids with dashes and repeated ids', async () => {
    const id = s.entry('Domain', '2027-08-01');
    const report = await s.run({ pageIds: [s.page(id).id, id] });
    expect(report.items).toMatchObject([{ key: id, status: 'success' }]);
  });

  it('continues with the remaining ones after reaching the request limit', async () => {
    const ids = ['2027-08-01', '2027-08-02', '2027-08-03'].map((date) => s.entry('Entry', date));
    s.calls = 5;
    expect((await s.run({ pageIds: ids })).followUp).toEqual({ kind: 'continue' });
    const second = await s.run({ pageIds: ids }, 'follow_up');
    expect(second.items.map(({ status }) => status)).toEqual(['success']);
    await s.run({ pageIds: ids }, 'follow_up');
    expect(s.ticktick.tasks).toHaveLength(3);
  });

  it('continues after Notion was unavailable', async () => {
    const id = s.entry('Domain', '2027-08-01');
    s.services.intercept(/query$/, failure(503), 3);
    await expect(s.run({ pageIds: [id] })).rejects.toThrow();
    await s.run({ pageIds: [id] }, 'follow_up');
    expect(s.ticktick.tasks).toHaveLength(1);
  });

  it('keeps an unclear one when another request follows before it was checked', async () => {
    const first = s.entry('First', '2027-08-01');
    const second = s.entry('Second', '2027-08-02');
    s.entry('Not chosen', '2027-08-03');
    s.services.intercept(CREATE, timeout, 2);
    await s.run({ pageIds: [first] });
    await s.run({ pageIds: [second] });
    s.now += SETTLE_MS;
    // The follow-ups of both requests are combined into one normal run.
    expect((await s.run(undefined, 'follow_up')).summary).toBe('2 tasks created');
    expect(s.titles()).toEqual(['First — Expires 01/08/2027', 'Second — Expires 02/08/2027']);
  });

  it.each([
    ['TickTick asks for a pause', CREATE, failure(429)],
    ['Notion cannot be read', /query$/, failure(503)],
  ])('stay requested in a normal run after %s, until they are done', async (_, route, respond) => {
    const [first, second] = [s.entry('First', '2027-08-01'), s.entry('Second', '2027-08-02')];
    s.entry('Not chosen', '2027-08-03');
    s.services.intercept(route, respond);
    for (const pageIds of [[first], [second], undefined]) {
      await s.run(pageIds && { pageIds }).catch(() => {});
      s.services.requests.length = 0;
    }
    s.services.clearInterceptors();
    expect((await s.preview()).tasks).toMatchObject([{ pageId: first }, { pageId: second }]);
    expect((await s.run(undefined, 'schedule')).summary).toBe('2 tasks created');
    expect(s.state).toEqual({ baseline: expect.anything() });
    expect((await s.run(undefined, 'schedule')).summary).toBe('Nothing to transfer');
  });

  it('are requested again by a retry after a refusal', async () => {
    const pageIds = [s.entry('Refused', '2027-08-01')];
    s.services.intercept(CREATE, failure(400), 1);
    await s.run({ pageIds });
    s.services.intercept(CREATE, failure(429), 1);
    await s.run({ pageIds }, 'retry');
    expect((await s.run(undefined, 'follow_up')).summary).toBe('1 task created');
  });

  it('stay requested while they are missing in a list that was cut off', async () => {
    const pageId = s.entry('Found', '2027-08-01');
    const { entries } = await s.preview();
    const requests = { keys: new Set(['beyond:2027-08-01']), pages: new Set([pageId, 'beyond']) };
    expect(openRequests(requests, { today: '2027-01-03', baseline: '2027-01-03', entries, truncated: true })).toEqual({
      keys: new Set(['beyond:2027-08-01', `${pageId}:2027-08-01`]),
      pages: new Set(['beyond']),
    });
  });

  it('are given up once the entry is renewed, disabled or refused', async () => {
    const [renewed, disabled, refused] = ['Renewed', 'Disabled', 'Refused'].map((title) => s.entry(title, '2027-08-01'));
    s.services.intercept(CREATE, failure(429), 1);
    await s.run({ pageIds: [renewed!, disabled!] });
    s.page(renewed!).expires = '2028-08-01';
    await s.action('setOverride', { pageId: disabled, override: { mode: 'disabled' } });
    s.services.intercept(CREATE, failure(400), 1);
    expect((await s.run({ pageIds: [refused!] })).summary).toBe('1 failed');
    expect(s.state).toEqual({ baseline: expect.anything() });
    expect((await s.run()).summary).toBe('Nothing to transfer');
  });

  it('does not transfer a renewed entry early in a follow-up', async () => {
    const renewed = s.entry('Renewed', '2027-08-01');
    const unclear = s.entry('Unclear', '2027-08-02');
    s.services.intercept(CREATE, (normal) => normal(), 1);
    s.services.intercept(CREATE, answerLost, 1);
    await s.run({ pageIds: [renewed, unclear] });
    s.page(renewed).expires = '2028-08-01';
    s.now += SETTLE_MS;
    const report = await s.run({ pageIds: [renewed, unclear] }, 'follow_up');
    expect(s.titles()).toHaveLength(2);
    expect(report.items).toMatchObject([
      { key: unclear, status: 'success' },
      { key: renewed, status: 'skipped', message: 'Transfers on 25/07/2028' },
    ]);
  });
});

describe('retrying', () => {
  const retry = async (keys: string[]) => {
    const { notionExpirationReminder } = await import('../../src/worker/automations/notion-expiration-reminder');
    return notionExpirationReminder.retryInput!(undefined, keys);
  };

  it('repeats the failed entries only', async () => {
    s.entry('Good', '2027-01-04');
    s.entry('Bad', '2027-01-05');
    s.services.intercept(CREATE, (normal, { body }) => (body.title.startsWith('Bad') ? failure(400)() : normal()), 2);
    const { items } = await s.run();
    const input = await retry(items.filter(({ status }) => status === 'failed').map(({ key }) => key));
    s.entry('New', '2027-01-06');
    const report = await s.run(input as { pageIds: string[] }, 'retry');
    expect(report.items).toMatchObject([{ title: 'Bad', status: 'success' }]);
    expect(s.titles()).toHaveLength(2);
  });

  it('does not transfer an entry early that was renewed after the failure', async () => {
    const id = s.entry('Domain', '2027-01-04');
    s.services.intercept(CREATE, () => json({}, 400), 1);
    await s.run();
    s.page(id).expires = '2028-01-04';
    const report = await s.run({ pageIds: [id] }, 'retry');
    expect(report.items).toMatchObject([{ status: 'skipped', message: 'Transfers on 28/12/2027' }]);
    expect(s.ticktick.tasks).toEqual([]);
  });

  it('becomes a normal run when nothing was handled or too much failed', async () => {
    expect(await retry([])).toBeUndefined();
    expect(await retry(Array.from({ length: 16 }, (_, i) => `page${i}`))).toBeUndefined();
  });
});
