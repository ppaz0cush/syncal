import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { RunDetail, RunInfo } from '../../src/shared/api';
import { automationRegistry } from '../../src/worker/automations/registry';
import {
  advance,
  alarmOf,
  DAY,
  HOUR,
  MINUTE,
  resetApp,
  runAlarm,
  runNextAlarm,
  signedIn,
  START,
} from '../helpers/app';
import { fakeAutomation, record, serviceError } from '../helpers/fakes';

let call: Awaited<ReturnType<typeof signedIn>>;

beforeEach(async () => {
  await resetApp();
  call = await signedIn();
});

const ID = 'greeter';
const TOMORROW_0600 = Date.parse('2070-01-01T23:00:00Z');

const start = (input?: unknown) => call('POST', `/automations/${ID}/run`, input === undefined ? undefined : { input });
const automation = async (id = ID) => (await call('GET', `/automations/${id}`)).body;
const runs = async (id = ID): Promise<RunInfo[]> => (await call('GET', `/runs?automationId=${id}`)).body.runs;
const detail = async (id: string): Promise<RunDetail> => (await call('GET', `/runs/${id}`)).body;
const lastRun = async (): Promise<RunInfo> => (await runs())[0]!;

/** Leaves the state behind that a crash during a run leaves behind. */
const crash = () => env.DB.prepare(`UPDATE runs SET status = 'running', started_at = queued_at`).run();

describe('manual runs', () => {
  it('queues the run and executes it in the alarm', async () => {
    fakeAutomation({
      run: async (ctx) => {
        await record(ctx, 'a', 'success');
        await ctx.recordItem({ key: 'b', title: 'B', status: 'skipped', message: 'Not today', url: 'https://b.test' });
        return { summary: 'Greeted 1' };
      },
    });

    const { status, body } = await start();
    expect(status).toBe(200);
    expect(body).toMatchObject({ created: true, run: { status: 'queued', trigger: 'manual', finishedAt: null } });

    advance(5_000);
    await runAlarm(ID);

    expect(await detail(body.run.id)).toEqual({
      run: {
        id: body.run.id,
        automationId: ID,
        trigger: 'manual',
        status: 'success',
        summary: 'Greeted 1',
        counts: { succeeded: 1, failed: 0, skipped: 1 },
        error: null,
        retryOf: null,
        retryable: false,
        queuedAt: START,
        startedAt: START + 5_000,
        finishedAt: START + 5_000,
      },
      items: [
        { key: 'a', title: 'Item a', status: 'success', message: null, url: null },
        { key: 'b', title: 'B', status: 'skipped', message: 'Not today', url: 'https://b.test' },
      ],
    });
    expect(await alarmOf(ID)).toBeNull();
  });

  it('turns simultaneous requests into one run', async () => {
    const { run } = fakeAutomation();
    const answers = await Promise.all(Array.from({ length: 6 }, () => start()));

    expect(answers.filter(({ body }) => body.created)).toHaveLength(1);
    expect(new Set(answers.map(({ body }) => body.run.id)).size).toBe(1);
    await runAlarm(ID);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await runs()).toHaveLength(1);
  });

  it('returns the active run while it executes, and refuses a request with specific input', async () => {
    const during: any[] = [];
    fakeAutomation({
      runInput: z.object({ only: z.string() }),
      run: async () => {
        during.push(await start(), await start({ only: 'a' }));
        return { summary: 'Done' };
      },
    });
    const first = await start();
    await runAlarm(ID);

    expect(during[0].body).toMatchObject({ created: false, run: { id: first.body.run.id, status: 'running' } });
    expect(during[1]).toMatchObject({ status: 409, body: { error: { code: 'run_in_progress' } } });
    expect(await runs()).toHaveLength(1);
  });

  it('passes validated input to the run and rejects invalid or unsupported input', async () => {
    const { run } = fakeAutomation({ runInput: z.object({ only: z.string() }) });
    expect((await start({ only: 1 })).body.error).toMatchObject({
      code: 'invalid_input',
      details: [{ path: 'input.only' }],
    });
    await start({ only: 'a' });
    await runAlarm(ID);
    expect(run.mock.calls[0]![0].run.input).toEqual({ only: 'a' });

    fakeAutomation();
    expect((await start({ only: 'a' })).body.error).toMatchObject({ code: 'invalid_input', details: [{ path: 'input' }] });
  });

  it('refuses to start before the configuration is complete', async () => {
    fakeAutomation({ defaultConfig: { greeting: '', connectionId: '' } });
    expect(await start()).toMatchObject({
      status: 409,
      body: { error: { code: 'not_ready', details: [{ code: 'greeting_missing', message: 'Enter a greeting.' }] } },
    });
    expect(await runs()).toEqual([]);
  });

  it('skips a queued run when the configuration has become incomplete', async () => {
    const { run } = fakeAutomation();
    await start();
    await call('PUT', `/automations/${ID}/config`, { config: { greeting: '', connectionId: '' } });
    await runAlarm(ID);

    expect(run).not.toHaveBeenCalled();
    const { status, summary } = await lastRun();
    expect(status).toBe('skipped');
    expect(summary).toContain('Enter a greeting.');
  });
});

describe('results', () => {
  it.each([
    [['failed', 'failed'], 'failed'],
    [['success', 'failed'], 'partial'],
    [['skipped', 'failed'], 'partial'],
    [[], 'success'],
  ] as const)('derives the status from the items %j', async (items, expected) => {
    fakeAutomation({
      run: async (ctx) => {
        for (const [index, status] of items.entries()) await record(ctx, `${index}`, status);
        return { summary: 'Done' };
      },
    });
    await start();
    await runAlarm(ID);
    expect((await lastRun()).status).toBe(expected);
  });

  it('keeps the items of a run that throws, and hides the text of unexpected errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeAutomation({
      run: async (ctx) => {
        await record(ctx, 'a', 'success');
        throw new Error('secret-token rejected');
      },
    });
    const { body } = await start();
    await runAlarm(ID);

    const { run, items } = await detail(body.run.id);
    expect(run).toMatchObject({ status: 'failed', retryable: true, counts: { succeeded: 1 }, error: { code: 'internal_error' } });
    expect(JSON.stringify(run)).not.toContain('secret-token');
    expect(items).toHaveLength(1);
    expect((await automation()).followUpAt).toBeNull();
  });
});

describe('schedule', () => {
  it('runs at the scheduled time and moves on to the next slot', async () => {
    const { run } = fakeAutomation();
    await call('POST', `/automations/${ID}/enable`);
    expect((await automation()).nextRunAt).toBe(TOMORROW_0600);

    await runNextAlarm(ID);
    expect(await lastRun()).toMatchObject({ trigger: 'schedule', status: 'success', startedAt: TOMORROW_0600 });
    expect(run).toHaveBeenCalledTimes(1);
    expect((await automation()).nextRunAt).toBe(TOMORROW_0600 + DAY);
    expect(await alarmOf(ID)).toBe(TOMORROW_0600 + DAY);
  });

  it('makes up for all missed slots with one run', async () => {
    const { run } = fakeAutomation();
    await call('POST', `/automations/${ID}/enable`);
    advance(5 * DAY);
    while ((await alarmOf(ID))! <= Date.now()) await runAlarm(ID);

    expect(run).toHaveBeenCalledTimes(1);
    expect((await automation()).nextRunAt).toBe(TOMORROW_0600 + 5 * DAY);
  });

  it('does not let an interval drift when a run starts late', async () => {
    fakeAutomation({ defaultSchedule: { kind: 'interval', minutes: 60 } });
    await call('POST', `/automations/${ID}/enable`);
    advance(HOUR + 7 * MINUTE);
    await runAlarm(ID);
    expect((await automation()).nextRunAt).toBe(START + 2 * HOUR);
  });

  it('moves the slot before the run starts, so a crash cannot repeat it', async () => {
    let during: number | null = null;
    fakeAutomation({
      run: async () => {
        during = (await automation()).nextRunAt;
        return { summary: 'Done' };
      },
    });
    await call('POST', `/automations/${ID}/enable`);
    await runNextAlarm(ID);
    expect(during).toBe(TOMORROW_0600 + DAY);
  });

  it('lets a queued normal run take over a due slot', async () => {
    const { run } = fakeAutomation();
    await call('POST', `/automations/${ID}/enable`);
    await start();
    advance(DAY);
    await runAlarm(ID);

    expect(run).toHaveBeenCalledTimes(1);
    expect(await alarmOf(ID)).toBe(TOMORROW_0600 + DAY);
  });

  it('keeps a due slot when the queued run has specific input', async () => {
    const { run } = fakeAutomation({ runInput: z.string() });
    await call('POST', `/automations/${ID}/enable`);
    await start('only this');
    advance(DAY);
    await runAlarm(ID);
    await runAlarm(ID);

    expect(run.mock.calls.map(([ctx]) => [ctx.run.trigger, ctx.run.input])).toEqual([
      ['manual', 'only this'],
      ['schedule', undefined],
    ]);
  });

  it('stops when the automation is disabled, but still allows manual runs', async () => {
    const { run } = fakeAutomation();
    await call('POST', `/automations/${ID}/enable`);
    await call('POST', `/automations/${ID}/disable`);
    expect(await automation()).toMatchObject({ enabled: false, nextRunAt: null });
    expect(await alarmOf(ID)).toBeNull();

    await start();
    await runAlarm(ID);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('interrupted runs', () => {
  it('marks the dead run as failed and repeats its work after a pause', async () => {
    const { run } = fakeAutomation({ runInput: z.string() });
    const { body } = await start('only this');
    await crash();
    await env.DB.prepare(`INSERT INTO run_items (run_id, seq, key, title, status) VALUES (?, 0, 'a', 'A', 'failed')`)
      .bind(body.run.id)
      .run();

    await runAlarm(ID);
    expect(run).not.toHaveBeenCalled();
    expect((await detail(body.run.id)).run).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
      counts: { succeeded: 0, failed: 1, skipped: 0 },
    });
    expect((await automation()).followUpAt).toBe(START + 10 * MINUTE);

    await runNextAlarm(ID);
    expect(run.mock.calls[0]![0].run).toMatchObject({ trigger: 'follow_up', input: 'only this' });
    expect(await automation()).toMatchObject({ followUpAt: null, lastRun: { trigger: 'follow_up', status: 'success' } });
  });

  it('continues after a lost alarm when the user starts a run', async () => {
    const { run } = fakeAutomation();
    await start();
    await crash();
    await runAlarm(ID);
    await env.DB.prepare(`UPDATE automations SET follow_up_at = NULL`).run();
    await crash();

    expect((await start()).body.created).toBe(false);
    expect(await alarmOf(ID)).toBe(Date.now());
    await runAlarm(ID);
    expect((await lastRun()).error?.code).toBe('interrupted');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('follow-up runs', () => {
  it('backs off while a service is down, then waits for the next regular run', async () => {
    fakeAutomation({
      run: async () => {
        throw serviceError('unavailable');
      },
    });
    await start();
    await runAlarm(ID);

    const waits: number[] = [];
    for (let at = await alarmOf(ID); at !== null; at = await alarmOf(ID)) {
      waits.push((at - Date.now()) / MINUTE);
      await runNextAlarm(ID);
    }
    expect(waits).toEqual([10, 30, 120, 360, 720]);
    expect(await lastRun()).toMatchObject({ status: 'failed', error: { code: 'mailbox_unavailable' } });

    await start();
    await runAlarm(ID);
    expect((await automation()).followUpAt).toBe(Date.now() + 10 * MINUTE);
  });

  it('respects the waiting time that a service asks for', async () => {
    fakeAutomation({
      run: async () => {
        throw serviceError('rate_limited', 3 * HOUR);
      },
    });
    await start();
    await runAlarm(ID);
    expect((await automation()).followUpAt).toBe(START + 3 * HOUR);
  });

  it('does not repeat a run by itself when only the user can fix the problem', async () => {
    fakeAutomation({
      run: async () => {
        throw serviceError('auth');
      },
    });
    await start();
    await runAlarm(ID);
    expect(await automation()).toMatchObject({ followUpAt: null, lastRun: { status: 'failed' } });
  });

  it('still checks unclear operations when only the user can fix the problem of the run', async () => {
    fakeAutomation({
      run: async (ctx) => {
        const perform = () => Promise.reject(new Error('No answer'));
        await ctx.effects.executeOnce('greeting', { request: null, perform });
        advance(5 * MINUTE);
        throw serviceError('auth');
      },
    });
    await start();
    await runAlarm(ID);
    expect((await automation()).followUpAt).toBe(START + 15 * MINUTE);
  });

  it('continues after a minute as long as there is progress', async () => {
    let status: 'success' | 'failed' = 'success';
    fakeAutomation({
      runInput: z.string(),
      run: async (ctx) => {
        await record(ctx, 'a', status);
        return { summary: 'More to do', followUp: { kind: 'continue' } };
      },
    });
    await start('batch');
    await runAlarm(ID);
    expect((await automation()).followUpAt).toBe(START + MINUTE);
    await runNextAlarm(ID);
    expect((await automation()).followUpAt).toBe(START + 2 * MINUTE);

    status = 'failed';
    await runNextAlarm(ID);
    expect((await automation()).followUpAt).toBe(START + 12 * MINUTE);
  });

  it('continues after a minute when the limit of external requests ended a run that made progress', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeAutomation({
      run: async (ctx) => {
        await record(ctx, 'a', 'success');
        throw serviceError('budget');
      },
    });
    await start();
    await runAlarm(ID);
    expect((await automation()).followUpAt).toBe(START + MINUTE);
  });

  it('starts over with short pauses after any success', async () => {
    const { run } = fakeAutomation();
    const checkLater = { summary: 'Check later', followUp: { kind: 'verify', notBefore: 0 } } as const;
    run.mockResolvedValue(checkLater);
    await start();
    await runAlarm(ID);
    await runNextAlarm(ID);
    expect((await automation()).followUpAt).toBe(Date.now() + 30 * MINUTE);

    run.mockImplementationOnce(async (ctx) => {
      await record(ctx, 'a', 'success');
      return checkLater;
    });
    await runNextAlarm(ID);
    expect((await automation()).followUpAt).toBe(Date.now() + 10 * MINUTE);
  });

  it('is cancelled when the automation is disabled, before or during the run', async () => {
    const definition = fakeAutomation({
      run: async () => ({ summary: 'Check later', followUp: { kind: 'verify', notBefore: 0 } }),
    });
    await call('POST', `/automations/${ID}/enable`);
    await start();
    await runAlarm(ID);
    expect((await automation()).followUpAt).toBe(START + 10 * MINUTE);
    await call('POST', `/automations/${ID}/disable`);
    expect((await automation()).followUpAt).toBeNull();

    await call('POST', `/automations/${ID}/enable`);
    definition.run.mockImplementationOnce(async () => {
      await call('POST', `/automations/${ID}/disable`);
      return { summary: 'Check later', followUp: { kind: 'verify', notBefore: 0 } };
    });
    await start();
    await runAlarm(ID);
    expect((await automation()).followUpAt).toBeNull();
    expect(await alarmOf(ID)).toBeNull();
  });

  it('finishes manual runs of a disabled automation', async () => {
    const { run } = fakeAutomation();
    run.mockResolvedValueOnce({ summary: 'Check later', followUp: { kind: 'verify', notBefore: START + HOUR } });
    await start();
    await runAlarm(ID);
    await runNextAlarm(ID);
    expect(await lastRun()).toMatchObject({ trigger: 'follow_up', startedAt: START + HOUR });
  });

  it('drops a waiting follow-up when a normal run has done everything', async () => {
    const { run } = fakeAutomation({ runInput: z.string() });
    const checkLater = { summary: 'Check later', followUp: { kind: 'verify', notBefore: 0 } } as const;
    run.mockResolvedValueOnce(checkLater);
    await start();
    await runAlarm(ID);
    await start();
    await runAlarm(ID);
    expect((await automation()).followUpAt).toBeNull();

    // It says nothing about work with specific input, and the other way round.
    for (const [open, finished] of [['only this', undefined], [undefined, 'only this']]) {
      await env.DB.prepare('UPDATE automations SET follow_up_at = NULL, follow_up_input = NULL').run();
      run.mockResolvedValueOnce(checkLater);
      await start(open);
      await runAlarm(ID);
      await start(finished);
      await runAlarm(ID);
      expect((await automation()).followUpAt).toBe(START + 10 * MINUTE);
    }
  });

  it('combines different open work into one normal run at the earlier time', async () => {
    const { run } = fakeAutomation({ runInput: z.string() });
    run.mockResolvedValue({ summary: 'Check later', followUp: { kind: 'verify', notBefore: 0 } });
    await start('a');
    await runAlarm(ID);
    advance(5 * MINUTE);
    await start('b');
    await runAlarm(ID);
    expect((await automation()).followUpAt).toBe(START + 10 * MINUTE);

    await runNextAlarm(ID);
    expect(run.mock.lastCall![0].run).toMatchObject({ trigger: 'follow_up', input: undefined });
  });
});

describe('technical failures', () => {
  it('never lets the alarm throw and tries again with growing pauses until the database is back', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { run } = fakeAutomation();
    await start();
    await env.DB.prepare('ALTER TABLE automations RENAME TO unavailable').run();

    const waits: number[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      await runNextAlarm(ID);
      waits.push(((await alarmOf(ID))! - Date.now()) / MINUTE);
    }
    expect(waits).toEqual([1, 2, 4, 8, 15, 15]);
    expect(log).toHaveBeenCalled();

    await env.DB.prepare('ALTER TABLE unavailable RENAME TO automations').run();
    await runNextAlarm(ID);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await lastRun()).toMatchObject({ status: 'success' });
    expect(await alarmOf(ID)).toBeNull();
  });

  it('stops the alarm of an automation that this version does not know, and keeps its work', async () => {
    fakeAutomation();
    await start();
    automationRegistry.clear();
    await runAlarm(ID);
    expect(await alarmOf(ID)).toBeNull();
    expect((await runs())[0]).toMatchObject({ status: 'queued' });
  });

  it('does not let one broken automation affect the others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeAutomation({
      type: 'faulty',
      readiness: () => {
        throw new Error('Bug');
      },
      connectionIds: () => {
        throw new Error('Bug');
      },
    });
    fakeAutomation({ type: 'damaged' });
    const { run } = fakeAutomation();
    await call('GET', '/automations');
    await env.DB.prepare(`UPDATE automations SET config = '{oops', schedule = '[]' WHERE id = 'damaged'`).run();

    const { status, body } = await call('GET', '/automations');
    expect(status).toBe(200);
    expect(body.automations.map((one: any) => [one.id, one.issues.map((issue: any) => issue.code)])).toEqual([
      ['faulty', ['readiness_failed']],
      ['damaged', ['schedule_invalid', 'config_invalid']],
      ['greeter', []],
    ]);
    await start();
    await runAlarm(ID);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('state', () => {
  it('merges changes, also when they happen at the same time', async () => {
    fakeAutomation({
      run: async (ctx) => {
        await ctx.setState({ cursor: { page: 1 }, old: true });
        await Promise.all([ctx.setState({ a: 1 }), ctx.setState({ 'b."c': 2 }), ctx.setState({ old: null })]);
        await ctx.setState({ cursor: { row: 2 } });
        return { summary: JSON.stringify(await ctx.getState()) };
      },
    });
    await start();
    await runAlarm(ID);
    expect(JSON.parse((await lastRun()).summary!)).toEqual({ cursor: { row: 2 }, a: 1, 'b."c': 2 });
  });
});
