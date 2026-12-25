import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTLE_MS } from '../../src/worker/platform/effects';
import { answerLost, connectionLost, failure, json, timeout } from '../integrations/fake-services';
import { Scenario, TICKTICK } from './scenario';

const CREATE = 'POST ticktick/task';
const UNDONE = 'POST ticktick/task/undone';
const COMPLETED = 'POST ticktick/task/completed';
const FILTER = 'POST ticktick/task/filter';

let s: Scenario;
let domain: string;
beforeEach(() => {
  s = new Scenario('2027-01-03');
  domain = s.entry('Domain', '2027-01-05');
});
afterEach(() => vi.unstubAllGlobals());

const creates = () => s.services.routes(/^POST ticktick\/task$/).length;
const settle = () => {
  s.now += SETTLE_MS;
};
const status = async () => (await s.list()).entries.find(({ pageId }) => pageId === domain)!.status;

describe('unclear creation', () => {
  it.each([
    ['a timeout', timeout],
    ['a lost connection', connectionLost],
    ['a server error', failure(502)],
    ['a success without a task', () => json({})],
  ])('asks for a check after %s and repeats nothing before that', async (_, respond) => {
    s.services.intercept(CREATE, respond);
    const report = await s.run();
    expect(report.summary).toBe('1 unclear');
    expect(report.items).toMatchObject([{ key: domain, status: 'failed' }]);
    expect(report.followUp).toEqual({ kind: 'verify', notBefore: s.now + SETTLE_MS });

    s.services.clearInterceptors();
    s.now += SETTLE_MS - 1;
    expect((await s.run()).followUp).toEqual({ kind: 'verify', notBefore: s.now + 1 });
    expect(creates()).toBe(1);
    expect(await status()).toBe('uncertain');
  });

  it('handles the other entries as usual', async () => {
    s.entry('Hosting', '2027-01-06');
    s.services.intercept(CREATE, timeout, 1);
    expect((await s.run()).summary).toBe('1 task created, 1 unclear');
  });

  it('creates the task once it is known to be missing', async () => {
    s.services.intercept(CREATE, timeout, 1);
    await s.run();
    settle();
    const report = await s.run(undefined, 'follow_up');
    expect(report.items).toMatchObject([{ key: domain, status: 'success' }]);
    expect(report.followUp).toBeUndefined();
    expect(s.titles()).toEqual(['Domain — Expires 05/01/2027']);
  });
});

describe('an unconfirmed task that exists', () => {
  beforeEach(async () => {
    s.services.intercept(CREATE, answerLost, 1);
    await s.run();
    settle();
  });
  const task = () => s.ticktick.tasks[0]!;
  const postponed = { startDate: '2027-01-12T17:00:00.000+0000', dueDate: '2027-01-12T17:00:00.000+0000' };

  it.each([
    ['is still open', () => {}],
    ['was renamed', () => void (task().title = 'Call the registrar')],
    ['was completed', () => s.ticktick.complete(task())],
    ['was marked as "won\'t do"', () => s.ticktick.complete(task(), -1)],
    ['was moved to another list', () => void (task().projectId = 'list-1')],
    // In each of these cases only one of the lookups can find it.
    ['was moved to another list and postponed by ten days', () => void Object.assign(task(), postponed, { projectId: 'list-1' })],
    [
      'was postponed and then completed',
      () => {
        Object.assign(task(), postponed);
        s.goTo('2027-01-08');
        s.ticktick.complete(task());
        s.goTo('2027-01-20');
      },
    ],
  ])('is found when it %s', async (_, change) => {
    change();
    const report = await s.run();
    expect(report.summary).toBe('1 task from an earlier run confirmed');
    expect(creates()).toBe(1);
    expect(await status()).toBe('transferred');
  });

  it.each([
    ['open tasks', UNDONE],
    ['tasks by date', FILTER],
    ['completed tasks', COMPLETED],
  ])('is not created again while the lookup of %s fails and the others find nothing', async (_, broken) => {
    for (const route of [UNDONE, FILTER, COMPLETED]) {
      s.services.intercept(route, route === broken ? failure(500) : () => json([]));
    }
    s.services.intercept('GET ticktick/project/inbox/data', () => json({ tasks: [] }));
    const report = await s.run();
    expect(report.items).toMatchObject([{ key: domain, status: 'failed', message: expect.stringContaining('not created again') }]);
    expect(report.followUp).toEqual({ kind: 'verify', notBefore: s.now + SETTLE_MS });
    expect(creates()).toBe(1);

    s.services.clearInterceptors();
    expect((await s.run()).summary).toBe('1 task from an earlier run confirmed');
  });

  it('is found by a working lookup even if another one fails', async () => {
    s.services.intercept(UNDONE, failure(500));
    expect((await s.run()).summary).toBe('1 task from an earlier run confirmed');
  });

  it.each([
    ['tasks by date', FILTER],
    ['completed tasks', COMPLETED],
  ])('is not created again when the list of %s is cut off', async (_, route) => {
    const unrelated = Array.from({ length: 200 }, (_, i) => ({ id: `other-${i}`, title: 'Other', content: '' }));
    for (const other of [UNDONE, FILTER, COMPLETED]) {
      s.services.intercept(other, () => json(other === route ? unrelated : []));
    }
    s.services.intercept('GET ticktick/project/inbox/data', () => json({ tasks: [] }));
    const report = await s.run();
    expect(report.items[0]!.message).toContain('too many tasks');
    expect(creates()).toBe(1);
  });

  it('is not created again while the inbox cannot be read, unless TickTick has no such list', async () => {
    const INBOX = 'GET ticktick/project/inbox/data';
    // The user removed the date and moved the task back to the inbox, where only this lookup can find it.
    for (const route of [UNDONE, FILTER, COMPLETED]) s.services.intercept(route, () => json([]));
    s.services.intercept(INBOX, failure(500));
    expect((await s.run()).summary).toBe('1 unclear');
    expect(creates()).toBe(1);

    s.services.clearInterceptors();
    s.ticktick.tasks.length = 0;
    s.services.intercept(INBOX, failure(404));
    expect((await s.run()).summary).toBe('1 task created');
  });

  describe.each([
    [
      'connection used for it was replaced, for example by a restore',
      () => {
        const connection = s.connections.get(TICKTICK)!;
        s.connections.delete(TICKTICK);
        s.connections.set('new', connection);
        s.config = { ...s.config, tickTickConnectionId: 'new' };
      },
    ],
    ['token was replaced', () => void (s.connections.get(TICKTICK)!.credentialsSetAt = s.now)],
  ])('after the TickTick %s', (_, replace) => {
    beforeEach(replace);

    it('is found in the selected account', async () => {
      expect((await s.run()).summary).toBe('1 task from an earlier run confirmed');
      expect(creates()).toBe(1);
    });

    it('stays unclear if it is not there, because it may be in another account', async () => {
      s.ticktick.tasks.length = 0;
      const report = await s.run();
      expect(report.summary).toBe('1 unclear');
      expect(report.items[0]!.message).toContain('may be in another account');
      expect(creates()).toBe(1);
    });
  });

  it('is confirmed even though the entry was completed or renewed meanwhile', async () => {
    Object.assign(s.page(domain), { status: 'Done', expires: '2028-01-05' });
    const report = await s.run();
    expect(report.items).toMatchObject([{ key: domain, status: 'success' }]);
    expect(creates()).toBe(1);
  });
});

describe('a missing task whose entry has changed', () => {
  beforeEach(async () => {
    s.services.intercept(CREATE, timeout, 1);
    await s.run();
    settle();
  });

  it.each([
    ['completed', { status: 'Done' }],
    ['renewed', { expires: '2028-01-05' }],
  ])('is not created after the entry was %s', async (_, change) => {
    Object.assign(s.page(domain), change);
    expect((await s.run()).summary).toBe('Nothing to transfer');
    expect(creates()).toBe(1);
  });

  it('is created with the current title', async () => {
    s.page(domain).title = 'example.org';
    await s.run();
    expect(s.titles()).toEqual(['example.org — Expires 05/01/2027']);
  });
});

describe('distinguishing tasks', () => {
  it('does not take the task of an earlier expiration date for the current one', async () => {
    s.page(domain).expires = '2027-01-04';
    await s.run();
    s.page(domain).expires = '2027-01-05';
    s.services.intercept(CREATE, timeout, 1);
    await s.run();
    settle();
    await s.run();
    expect(s.titles()).toEqual(['Domain — Expires 04/01/2027', 'Domain — Expires 05/01/2027']);
  });

  it('fetches the lists once for several unclear transfers', async () => {
    s.entry('Hosting', '2027-01-06');
    s.entry('Passport', '2027-01-07');
    s.services.intercept(CREATE, answerLost, 2);
    s.services.intercept(CREATE, timeout, 1);
    await s.run();
    settle();
    const report = await s.run();
    expect(report.summary).toBe('1 task created, 2 tasks from an earlier run confirmed');
    for (const route of [UNDONE, COMPLETED, FILTER]) expect(s.services.bodies(route)).toHaveLength(1);
    expect(new Set(s.titles()).size).toBe(3);
    expect(s.titles()).toHaveLength(3);
  });

  it('finishes a transfer that a crashed run left behind', async () => {
    // TickTick has created the task, but the run dies before it can store that.
    vi.spyOn(s.effects, 'markDone').mockRejectedValue(new Error('crash'));
    vi.spyOn(scheduler, 'wait').mockResolvedValue(undefined);
    await expect(s.run()).rejects.toThrow('crash');
    vi.restoreAllMocks();
    expect(await status()).toBe('in_progress');

    settle();
    expect((await s.run()).items).toMatchObject([{ key: domain, status: 'success' }]);
    expect(creates()).toBe(1);
  });
});

describe('an unclear creation after a reset', () => {
  const reset = () => s.action('resetTransfer', { pageId: domain, expiresOn: '2027-01-05' });

  it('is not confirmed by the task from before the reset', async () => {
    await s.run();
    await reset();
    s.services.intercept(CREATE, timeout, 1);
    await s.run();
    settle();
    expect((await s.run()).summary).toBe('1 task created');
    expect(s.titles()).toHaveLength(2);
  });

  it('is confirmed by the new task', async () => {
    await s.run();
    await reset();
    s.services.intercept(CREATE, answerLost, 1);
    await s.run();
    settle();
    expect((await s.run()).summary).toBe('1 task from an earlier run confirmed');
    expect(s.titles()).toHaveLength(2);
  });

  it('is left to the user when the earlier task was confirmed by hand and cannot be told apart', async () => {
    s.services.intercept(CREATE, answerLost, 1);
    await s.run();
    settle();
    await s.action('resolveTransfer', { pageId: domain, expiresOn: '2027-01-05', resolution: 'transferred' });
    await reset();
    s.services.intercept(CREATE, timeout, 1);
    await s.run();
    settle();
    expect((await s.run()).items[0]!.message).toContain('before the reset');
    expect(s.titles()).toHaveLength(1);
    expect(await status()).toBe('uncertain');
  });
});
