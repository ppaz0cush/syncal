import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zonedToInstant } from '../../src/shared/time';
import { tickTickIntegration } from '../../src/worker/integrations/ticktick';
import { TickTickClient, UNDONE_RANGE_MS } from '../../src/worker/integrations/ticktick/client';
import { dayOf, formatStartOfDay } from '../../src/worker/integrations/ticktick/dates';
import { verifyTaskCreation } from '../../src/worker/integrations/ticktick/diagnostics';
import type { IntegrationContext } from '../../src/worker/platform/definitions';
import { CallBudget } from '../../src/worker/platform/http';
import { FakeServices, TICKTICK_TOKEN, answerLost, connectionLost, failure, json, timeout } from './fake-services';

const TIME_ZONE = 'Asia/Ho_Chi_Minh';
const now = zonedToInstant('2027-01-03', '00:30', TIME_ZONE);

let services: FakeServices;
let ctx: IntegrationContext;
let client: TickTickClient;

beforeEach(() => {
  services = new FakeServices(() => now);
  vi.stubGlobal('fetch', services.fetch);
  ctx = { env, budget: new CallBudget(), now: () => now, timeZone: TIME_ZONE, onError: async () => {} };
  client = new TickTickClient(TICKTICK_TOKEN, ctx);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const newTask = { title: 'Renew', content: 'Details', date: '2027-01-03', timeZone: TIME_ZONE };

describe('dates', () => {
  it.each([
    ['2027-01-03', 'Asia/Ho_Chi_Minh', '2027-01-03T00:00:00+0700'],
    ['2027-07-01', 'America/New_York', '2027-07-01T00:00:00-0400'],
    ['2027-01-01', 'America/New_York', '2027-01-01T00:00:00-0500'],
    ['2027-01-03', 'Asia/Kolkata', '2027-01-03T00:00:00+0530'],
    ['2027-01-03', 'America/St_Johns', '2027-01-03T00:00:00-0330'],
    // Midnight does not exist on this day, because the clocks go forward.
    ['2026-09-06', 'America/Santiago', '2026-09-06T01:00:00-0300'],
  ])('writes the start of %s in %s', (date, timeZone, expected) => {
    expect(formatStartOfDay(date, timeZone)).toBe(expected);
    expect(dayOf(expected, timeZone)).toBe(date);
  });

  it('reads the UTC form that TickTick returns as the local day', () => {
    expect(dayOf('2027-01-02T17:00:00.000+0000', TIME_ZONE)).toBe('2027-01-03');
    expect(dayOf('soon', TIME_ZONE)).toBeNull();
  });
});

describe('creating a task', () => {
  it.each([
    ['a server error', failure(500)],
    ['a lost connection', connectionLost],
    ['a timeout', timeout],
    ['a success without a task', () => json({})],
    ['an empty success', () => new Response(null, { status: 200 })],
  ])('is not repeated and stays unclear after %s', async (_, respond) => {
    services.intercept('POST ticktick/task', respond);
    await expect(client.createTask(newTask)).rejects.toMatchObject({ outcome: 'unknown' });
    expect(services.requests).toHaveLength(1);
  });

  it.each([400, 401, 403, 404, 429])('is not repeated and certainly had no effect after a %i', async (status) => {
    services.intercept('POST ticktick/task', failure(status));
    await expect(client.createTask(newTask)).rejects.toMatchObject({ outcome: 'not_applied' });
    expect(services.requests).toHaveLength(1);
  });
});

describe('lookups', () => {
  it('refuses a range for which TickTick silently returns nothing', async () => {
    await expect(client.listUndone({ from: now, to: now + UNDONE_RANGE_MS + 1000 })).rejects.toThrow(RangeError);
    services.ticktick.add({ day: '2027-01-10' });
    expect(await client.listUndone({ from: now, to: now + UNDONE_RANGE_MS })).toHaveLength(1);
  });

  it('does not take an empty answer for an empty list', async () => {
    services.intercept('POST ticktick/task/completed', () => new Response(null, { status: 200 }));
    await expect(client.listCompleted({ from: 0, to: now })).rejects.toMatchObject({ kind: 'bad_response' });
  });
});

describe('connection test', () => {
  const test = (token = TICKTICK_TOKEN) =>
    tickTickIntegration.test(tickTickIntegration.createClient({ token }, ctx), ctx);

  it('accepts an alias of the time zone', async () => {
    services.ticktick.timeZone = 'Asia/Saigon';
    const result = await test();
    expect(result.status).toBe('ok');
    expect(result.checks.every(({ ok }) => ok)).toBe(true);
  });

  it('warns about another time zone without failing', async () => {
    services.ticktick.timeZone = 'Europe/Berlin';
    const result = await test();
    expect(result.status).toBe('ok');
    expect(result.checks).toContainEqual(
      expect.objectContaining({ ok: false, detail: expect.stringContaining('Europe/Berlin') }),
    );
  });

  it('never shows the token that TickTick repeats in its answer', async () => {
    const result = await test('tp_revoked_secret');
    expect(result.status).toBe('auth_error');
    expect(JSON.stringify(result)).not.toContain('tp_revoked_secret');
  });

  it('writes nothing', async () => {
    await test();
    expect(services.routes()).toEqual(['GET ticktick/project', 'POST ticktick/preference']);
  });
});

describe('Verify task creation', () => {
  const verify = () => verifyTaskCreation(client, ctx, async () => {});
  const failed = (checks: { label: string; ok: boolean }[]) => checks.filter(({ ok }) => !ok).map(({ label }) => label);

  it('passes, dates the task today and leaves nothing behind', async () => {
    const result = await verify();
    expect(failed(result.checks)).toEqual([]);
    expect(result.status).toBe('ok');
    expect(services.bodies('POST ticktick/task')).toEqual([
      expect.objectContaining({ isAllDay: true, dueDate: '2027-01-03T00:00:00+0700' }),
    ]);
    expect(services.ticktick.tasks).toEqual([]);
  });

  it('waits for lists that are updated late', async () => {
    services.intercept('POST ticktick/task/filter', () => json([]), 2);
    expect((await verify()).status).toBe('ok');
  });

  it.each([
    ['day', { dueDate: '2027-01-01T17:00:00.000+0000' }, 'It is due today'],
    ['kind', { isAllDay: false }, 'It is an all-day task'],
    ['title', { title: 'Other' }, 'The title is unchanged'],
    ['list', { projectId: 'list-1' }, 'It is in the Inbox'],
  ])('notices a changed %s and still deletes the task', async (_, change, label) => {
    services.intercept('POST ticktick/task', (normal) => {
      normal();
      return json(Object.assign(services.ticktick.tasks[0]!, change));
    });
    const result = await verify();
    expect(result.status).toBe('error');
    expect(failed(result.checks)).toEqual([label]);
    expect(services.ticktick.tasks).toEqual([]);
  });

  it.each([
    ['POST ticktick/task/filter', 'The lookup by date finds it'],
    ['POST ticktick/task/completed', 'The lookup of completed tasks finds it'],
  ])('deletes the task when %s fails', async (route, label) => {
    services.intercept(route, failure(500), 3);
    const result = await verify();
    expect(failed(result.checks)).toEqual([label]);
    expect(services.ticktick.tasks).toEqual([]);
  });

  it('names the task when it cannot be deleted', async () => {
    services.intercept(/^DELETE/, failure(500));
    const result = await verify();
    expect(result.status).toBe('error');
    expect(result.message).toContain(services.ticktick.tasks[0]!.title);
    expect(failed(result.checks)).toEqual(['Delete the test task']);
  });

  it('notices a deletion that had no effect', async () => {
    services.intercept(/^DELETE/, () => new Response(null, { status: 200 }));
    expect((await verify()).message).toContain('could not be deleted');
  });

  it('finds and deletes a task whose creation was not confirmed', async () => {
    services.intercept('POST ticktick/task', answerLost);
    const result = await verify();
    expect(result.status).toBe('error');
    expect(services.ticktick.tasks).toEqual([]);
  });

  it('stops when TickTick refuses to create the task', async () => {
    services.intercept('POST ticktick/task', failure(403));
    expect((await verify()).status).toBe('permission_error');
    expect(services.requests).toHaveLength(1);
  });
});
