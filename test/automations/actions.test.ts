import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { transferKey } from '../../src/shared/automations/notion-expiration-reminder';
import { notionExpirationReminder } from '../../src/worker/automations/notion-expiration-reminder';
import { SETTLE_MS } from '../../src/worker/platform/effects';
import { answerLost, failure, timeout } from '../integrations/fake-services';
import { Scenario } from './scenario';

const CREATE = 'POST ticktick/task';

let s: Scenario;
beforeEach(() => {
  s = new Scenario('2027-01-03');
});
afterEach(() => vi.unstubAllGlobals());

const statuses = async () =>
  Object.fromEntries((await s.list()).entries.map(({ title, status }) => [title, status]));

describe('preview', () => {
  it('shows exactly the tasks that the following run creates', async () => {
    s.config.ignoreExpiredBefore = '2026-12-01';
    for (let i = 0; i < 17; i++) s.entry(`Entry ${i}`, `2026-12-${String(28 - i).padStart(2, '0')}`);
    const long = s.entry('Long lead', '2027-03-01');
    await s.setLead(long, 90);
    s.entry('Completed', '2027-01-04', 'Done');
    s.entry('Later', '2027-05-01');
    s.services.intercept(CREATE, failure(400), 1);
    await s.run();

    const { tasks } = await s.preview();
    const before = s.services.bodies(CREATE).length;
    await s.run();
    const created = s.services.bodies(CREATE).slice(before);
    expect(created.length).toBeGreaterThan(0);
    expect(tasks.map(({ task }) => [task.title, task.content, `${task.dueDate}T00:00:00+0700`])).toEqual(
      created.map(({ title, content, dueDate }) => [title, content, dueDate]),
    );
  });

  it('uses a draft without any side effect', async () => {
    const id = s.entry('Domain', '2027-01-20');
    await s.setLead(s.entry('Passport', '2027-06-01'), 1);
    await s.run();
    const before = { stored: await s.stored(), state: structuredClone(s.state) };
    const saved = s.config;
    s.services.requests.length = 0;

    const draft = { ...saved, defaultLeadDays: 30, tickTickConnectionId: null, expirationProperty: { ...saved.expirationProperty! } };
    const { tasks, entries } = await s.preview(draft);
    expect(tasks.map(({ pageId }) => pageId)).toEqual([id]);
    expect(entries).toHaveLength(2);
    expect((await s.preview()).tasks).toEqual([]);

    expect(s.services.routes(/ticktick/)).toEqual([]);
    expect({ stored: await s.stored(), state: s.state }).toEqual(before);
  });

  it('assumes today as the first use before anything is saved', async () => {
    s.entry('Old', '2026-12-31');
    s.entry('New', '2027-01-03');
    const list = await s.list();
    expect(list.baseline).toBe('2027-01-03');
    expect(await statuses()).toEqual({ Old: 'skipped', New: 'due' });
    expect(s.state).toEqual({});
  });
});

describe('enabling', () => {
  it('fixes the first use, so that nothing is lost until the first run', async () => {
    await notionExpirationReminder.onActivate!(s.context());
    s.entry('Domain', '2027-01-04');
    s.goTo('2027-01-06');
    await s.run();
    expect(s.titles()).toEqual(['Domain — Expires 04/01/2027']);
  });

  it('keeps the first use when it is enabled again', async () => {
    await notionExpirationReminder.onActivate!(s.context());
    s.goTo('2027-02-01');
    await notionExpirationReminder.onActivate!(s.context());
    expect((await s.list()).baseline).toBe('2027-01-03');
  });
});

describe('reminder settings', () => {
  it('stores, replaces and removes them, whatever form the page id has', async () => {
    const id = s.entry('Domain', '2027-01-20');
    await s.setLead(s.page(id).id.toUpperCase(), 17);
    expect(await statuses()).toEqual({ Domain: 'due' });
    await s.action('setOverride', { pageId: id, override: { mode: 'disabled' } });
    expect(await statuses()).toEqual({ Domain: 'disabled' });
    expect((await s.stored()).overrides).toHaveLength(1);
    await s.action('setOverride', { pageId: s.page(id).id, override: { mode: 'default' } });
    expect((await s.stored()).overrides).toEqual([]);
  });

  it('survives when an entry disappears from Notion for a while', async () => {
    const id = s.entry('Domain', '2027-01-20');
    await s.setLead(id, 17);
    const pages = s.notion.pages;
    s.notion.pages = [];
    await s.run();
    s.notion.pages = pages;
    await s.run();
    expect(s.titles()).toEqual(['Domain — Expires 20/01/2027']);
  });
});

describe('resolving an unclear transfer', () => {
  let id: string;
  beforeEach(async () => {
    id = s.entry('Domain', '2027-01-05');
    s.services.intercept(CREATE, timeout, 1);
    await s.run();
  });
  const resolve = (resolution: string, pageId = id) =>
    s.action('resolveTransfer', { pageId, expiresOn: '2027-01-05', resolution });

  it('has to wait until the original request is certainly over', async () => {
    const pending = { code: 'verification_pending', status: 409, details: { verifyAfter: s.now + SETTLE_MS } };
    s.now += SETTLE_MS - 1;
    await expect(resolve('retry')).rejects.toMatchObject(pending);
    await expect(resolve('transferred')).rejects.toMatchObject(pending);
    expect(await statuses()).toEqual({ Domain: 'uncertain' });
  });

  it('"retry" lets the next run create it', async () => {
    s.now += SETTLE_MS;
    expect(await resolve('retry')).toMatchObject({ transfer: { state: 'failed' } });
    await s.run();
    expect(s.titles()).toHaveLength(1);
  });

  it('"transferred" is final', async () => {
    s.now += SETTLE_MS;
    expect(await resolve('transferred', s.page(id).id)).toMatchObject({
      transfer: { state: 'transferred', createdOn: '2027-01-03' },
    });
    await s.run();
    expect(s.ticktick.tasks).toEqual([]);
    expect(await s.effects.get(transferKey(id, '2027-01-05'))).toMatchObject({ result: { manual: true } });
    expect(await resolve('transferred')).toMatchObject({ transfer: { state: 'transferred' } });
  });

  it('never releases a task that has been found in the meantime', async () => {
    s.now += SETTLE_MS;
    await resolve('transferred');
    await expect(resolve('retry')).rejects.toMatchObject({ code: 'already_transferred', status: 409 });
    expect(await statuses()).toEqual({ Domain: 'transferred' });
  });

  it('refuses unknown transfers', async () => {
    await expect(resolve('transferred', 'f'.repeat(32))).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('stays listed when the entry was renewed or deleted', async () => {
    const other = s.entry('Hosting', '2027-01-06');
    s.services.intercept(CREATE, answerLost, 1);
    await s.run();
    s.page(other).expires = '2028-01-06';
    s.notion.pages = s.notion.pages.filter(({ title }) => title !== 'Domain');
    const { entries, unresolved } = await s.list();
    expect(entries).toMatchObject([{ title: 'Hosting', status: 'pending' }]);
    expect(unresolved).toMatchObject([
      { pageId: id, title: 'Domain', expiresOn: '2027-01-05', transfer: { state: 'uncertain' } },
      { pageId: other, title: 'Hosting', expiresOn: '2027-01-06', url: s.notion.urlOf(s.page(other)) },
    ]);
  });
});

describe('resetting a transfer', () => {
  const reset = (pageId: string, expiresOn: string) => s.action('resetTransfer', { pageId, expiresOn });

  it('creates nothing by itself and lets the next run create one new task', async () => {
    const id = s.entry('Domain', '2027-01-05');
    await s.run();
    expect(await reset(s.page(id).id, '2027-01-05')).toEqual({ transfer: null });
    expect(await reset(id, '2027-01-05')).toEqual({ transfer: null });
    expect(await statuses()).toEqual({ Domain: 'due' });
    expect(s.titles()).toHaveLength(1);

    s.goTo('2027-01-04');
    expect((await s.run()).summary).toBe('1 task created');
    await s.run();
    expect(s.titles()).toHaveLength(2);
    expect((await s.list()).entries[0]!.transfer).toMatchObject({ state: 'transferred', createdOn: '2027-01-04' });
  });

  it('follows the current settings of the entry', async () => {
    const disabled = s.entry('Disabled', '2027-01-05');
    const completed = s.entry('Completed', '2027-01-05');
    const later = s.entry('Later', '2027-03-01');
    await s.run({ pageIds: [later] });
    await s.run();
    await s.action('setOverride', { pageId: disabled, override: { mode: 'disabled' } });
    s.page(completed).status = 'Done';
    for (const [pageId, date] of [[disabled, '2027-01-05'], [completed, '2027-01-05'], [later, '2027-03-01']] as const) {
      await reset(pageId, date);
    }
    expect(await statuses()).toEqual({ Disabled: 'disabled', Completed: 'excluded', Later: 'pending' });
    await s.run();
    expect(s.titles()).toHaveLength(3);
  });

  it('forgets an earlier "Transfer now" that was settled by hand', async () => {
    const id = s.entry('Later', '2027-03-01');
    s.services.intercept(CREATE, timeout, 1);
    await s.run({ pageIds: [id] });
    s.now += SETTLE_MS;
    await s.action('resolveTransfer', { pageId: id, expiresOn: '2027-03-01', resolution: 'transferred' });
    await reset(id, '2027-03-01');
    await s.run();
    expect(s.ticktick.tasks).toEqual([]);
    expect(await statuses()).toEqual({ Later: 'pending' });
  });

  it('refuses unknown and unclear transfers', async () => {
    const id = s.entry('Domain', '2027-01-05');
    await expect(reset(id, '2027-01-05')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    s.services.intercept(CREATE, answerLost, 1);
    await s.run();
    s.now += SETTLE_MS;
    await expect(reset(id, '2027-01-05')).rejects.toMatchObject({ code: 'transfer_unresolved', status: 409 });
    expect(await statuses()).toEqual({ Domain: 'uncertain' });
  });
});
