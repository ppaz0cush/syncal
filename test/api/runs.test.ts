import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { RunInfo } from '../../src/shared/api';
import { advance, MINUTE, resetApp, runAlarm, signedIn, START } from '../helpers/app';
import { fakeAutomation, record } from '../helpers/fakes';

let call: Awaited<ReturnType<typeof signedIn>>;

beforeEach(async () => {
  await resetApp();
  call = await signedIn();
});

const page = async (query: string) => (await call('GET', `/runs?${query}`)).body;
const ids = (runs: RunInfo[]) => runs.map(({ id }) => id);

const insert = (id: string, queuedAt: number, status = 'success', automationId = 'greeter') =>
  env.DB.prepare(`INSERT INTO runs (id, automation_id, trigger, status, queued_at) VALUES (?, ?, 'schedule', ?, ?)`)
    .bind(id, automationId, status, queuedAt)
    .run();

describe('history', () => {
  it('has stable pages, also for runs of the same moment and while new runs arrive', async () => {
    for (const [id, at] of [['a', 1], ['b', 2], ['c', 2], ['d', 2], ['e', 3]] as const) await insert(id, at);
    const first = await page('limit=2');
    expect(ids(first.runs)).toEqual(['e', 'd']);
    await insert('f', 4);
    const second = await page(`limit=2&cursor=${first.nextCursor}`);
    expect(ids(second.runs)).toEqual(['c', 'b']);
    const third = await page(`limit=2&cursor=${second.nextCursor}`);
    expect(ids(third.runs)).toEqual(['a']);
    expect(third.nextCursor).toBeNull();
  });

  it('can be filtered, also across pages', async () => {
    await insert('a', 1, 'failed');
    await insert('b', 2, 'failed');
    await insert('c', 3, 'success');
    await insert('d', 3, 'failed', 'other');
    await insert('e', 4, 'failed');
    expect(ids((await page('status=failed&automationId=greeter')).runs)).toEqual(['e', 'b', 'a']);
    expect(ids((await page('from=2&to=4')).runs)).toEqual(['d', 'c', 'b']);
    const first = await page('status=failed&automationId=greeter&limit=1&to=4');
    expect(ids(first.runs)).toEqual(['b']);
    const second = await page(`status=failed&automationId=greeter&limit=1&to=4&cursor=${first.nextCursor}`);
    expect(ids(second.runs)).toEqual(['a']);
  });

  it('rejects invalid queries', async () => {
    for (const query of ['cursor=nonsense', 'limit=101', 'status=unknown', 'from=yesterday']) {
      expect((await call('GET', `/runs?${query}`)).body.error.code).toBe('invalid_input');
    }
    expect((await call('GET', '/runs/unknown')).status).toBe(404);
  });
});

describe('retry', () => {
  /** Runs once with two failed items and returns the id of that run. */
  async function failOnce(input?: unknown): Promise<string> {
    const { body } = await call('POST', '/automations/greeter/run', input === undefined ? undefined : { input });
    await runAlarm('greeter');
    return body.run.id;
  }
  const partly = async (ctx: any) => {
    await record(ctx, 'a', 'success');
    await record(ctx, 'b', 'failed');
    await record(ctx, 'c', 'failed');
    return { summary: 'Done' };
  };

  it('repeats the failed items only, when the automation supports it', async () => {
    const { run } = fakeAutomation({
      runInput: z.object({ only: z.array(z.string()) }),
      retryInput: (_original, failedKeys) => ({ only: failedKeys }),
      run: partly,
    });
    const id = await failOnce();
    advance(MINUTE);
    const { status, body } = await call('POST', `/runs/${id}/retry`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ created: true, run: { trigger: 'retry', retryOf: id, status: 'queued', queuedAt: START + MINUTE } });
    await runAlarm('greeter');
    expect(run.mock.lastCall![0].run).toEqual({ id: body.run.id, trigger: 'retry', input: { only: ['b', 'c'] } });
  });

  it('uses the original input otherwise', async () => {
    const { run } = fakeAutomation({ runInput: z.string(), run: partly });
    const id = await failOnce('this');
    await call('POST', `/runs/${id}/retry`);
    await runAlarm('greeter');
    expect(run.mock.lastCall![0].run).toMatchObject({ trigger: 'retry', input: 'this' });
  });

  it('is possible only for runs that failed at least partly', async () => {
    fakeAutomation();
    const id = await failOnce();
    expect(await call('POST', `/runs/${id}/retry`)).toMatchObject({ status: 409, body: { error: { code: 'not_retryable' } } });
    expect((await call('POST', '/runs/unknown/retry')).status).toBe(404);

    await insert('orphan', 1, 'failed', 'retired');
    expect((await call('POST', '/runs/orphan/retry')).status).toBe(404);
  });

  it('does not get mixed up with another active run', async () => {
    fakeAutomation({ runInput: z.string(), run: partly });
    const [normal, specific] = [await failOnce(), await failOnce('this')];
    const active = (await call('POST', '/automations/greeter/run')).body.run;
    expect((await call('POST', `/runs/${normal}/retry`)).body).toMatchObject({ created: false, run: { id: active.id } });
    expect((await call('POST', `/runs/${specific}/retry`)).body.error.code).toBe('run_in_progress');
  });
});
