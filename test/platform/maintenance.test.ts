import { createExecutionContext, createScheduledController, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/worker/env';
import worker from '../../src/worker/index';
import { openClient } from '../../src/worker/platform/connections';
import { CallBudget } from '../../src/worker/platform/http';
import { alarmOf, DAY, HOUR, resetApp, signedIn, START } from '../helpers/app';
import { fakeAutomation, fakeIntegration } from '../helpers/fakes';

beforeEach(resetApp);

const cron = (bindings: Env = env) => worker.scheduled(createScheduledController(), bindings, createExecutionContext());

const ids = async (table: string, column = 'id') =>
  (await env.DB.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY 1`).all()).results.map(({ id }) => id);

describe('history', () => {
  const insert = (id: string, daysAgo: number, status: string, automationId = 'greeter') =>
    env.DB.batch([
      env.DB.prepare(`INSERT INTO runs (id, automation_id, trigger, status, queued_at) VALUES (?, ?, 'manual', ?, ?)`).bind(
        id,
        automationId,
        status,
        START - daysAgo * DAY,
      ),
      env.DB.prepare(`INSERT INTO run_items (run_id, seq, key, title, status) VALUES (?, 0, 'k', 'T', 'success')`).bind(id),
    ]);

  it('is deleted after the retention period, except for unfinished runs and the latest finished one', async () => {
    fakeAutomation();
    await insert('old', 91, 'success');
    await insert('old-failed', 95, 'failed');
    await insert('recent', 89, 'success');
    await insert('other-older', 400, 'success', 'other');
    await insert('other-last', 300, 'skipped', 'other');
    await insert('other-queued', 200, 'queued', 'other');
    await insert('third-queued', 400, 'queued', 'third');
    await insert('third-running', 300, 'running', 'third');
    await insert('third-last', 200, 'success', 'third');
    await env.DB.prepare(
      `INSERT INTO effects (automation_id, key, state, claim_token, claimed_at, created_at, updated_at)
       VALUES ('greeter', 'ancient', 'done', 't', 0, 0, 0)`,
    ).run();

    await cron();
    const kept = ['other-last', 'other-queued', 'recent', 'third-last', 'third-queued', 'third-running'];
    expect(await ids('runs')).toEqual(kept);
    expect(await ids('run_items', 'run_id')).toEqual(kept);
    expect(await ids('effects', 'key')).toEqual(['ancient']);
  });

  it('is kept as long as the user wants', async () => {
    const call = await signedIn();
    await call('PUT', '/settings', { retentionDays: 10 });
    await insert('a', 11, 'success');
    await insert('b', 9, 'success');
    await insert('c', 1, 'success');
    await cron();
    expect(await ids('runs')).toEqual(['b', 'c']);
  });

  it('is deleted in small steps', async () => {
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 450)
       INSERT INTO runs (id, automation_id, trigger, status, queued_at) SELECT 'r' || i, 'greeter', 'manual', 'success', i FROM n`,
    ).run();
    const left = [];
    for (let i = 0; i < 4; i++) {
      await cron();
      left.push((await ids('runs')).length);
    }
    expect(left).toEqual([250, 50, 1, 1]);
    expect(await ids('runs')).toEqual(['r450']);
  });
});

describe('runners', () => {
  it('get their lost alarms and next runs back', async () => {
    fakeAutomation();
    fakeAutomation({ type: 'second' });
    const call = await signedIn();
    for (const id of ['greeter', 'second']) {
      await call('POST', `/automations/${id}/enable`);
      await runInDurableObject(env.RUNNER.getByName(id), (_instance, state) => state.storage.deleteAlarm());
    }
    await env.DB.prepare(`UPDATE automations SET next_run_at = NULL WHERE id = 'second'`).run();
    expect(await alarmOf('greeter')).toBeNull();

    await cron();
    expect(await alarmOf('greeter')).toBe(START + 23 * HOUR);
    expect(await alarmOf('second')).toBe(START + 23 * HOUR);
  });

  it('are created for new automations before anybody opens the app', async () => {
    fakeAutomation();
    await cron();
    expect(await ids('automations')).toEqual(['greeter']);
  });
});

describe('key rotation', () => {
  const key = (byte: number) => Buffer.alloc(32, byte).toString('base64');
  const rotated: Env = { ...env, ENCRYPTION_KEY: key(9), ENCRYPTION_KEY_PREVIOUS: env.ENCRYPTION_KEY };

  it('rewrites everything with the current key, and leaves unreadable credentials alone', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeIntegration();
    const call = await signedIn();
    for (const name of ['damaged', 'first', 'second']) {
      await call('POST', '/connections', { integration: 'mailbox', name, credentials: { token: name, server: 's' } });
    }
    await env.DB.prepare(`UPDATE connections SET credentials_enc = 'v1.unknown.a.b' WHERE name = 'damaged'`).run();
    const envelopes = () => ids('connections', 'credentials_enc');
    const before = await envelopes();

    await cron(rotated);
    const after = await envelopes();
    expect(after.filter((envelope) => before.includes(envelope))).toEqual(['v1.unknown.a.b']);
    await cron(rotated);
    expect(await envelopes()).toEqual(after);

    const newKeyOnly: Env = { ...env, ENCRYPTION_KEY: key(9) };
    const id = await env.DB.prepare(`SELECT id FROM connections WHERE name = 'second'`).first<string>('id');
    const { client } = await openClient(newKeyOnly, fakeIntegration(), id!, { budget: new CallBudget(), timeZone: 'UTC' });
    expect(client.token).toBe('second');
    expect(log).not.toHaveBeenCalled();
  });
});

it('removes expired sessions, and one failing step does not stop the others', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  await signedIn();
  vi.setSystemTime(START + 29 * DAY);
  await signedIn();
  vi.setSystemTime(START + 30 * DAY);
  await env.DB.prepare('DROP TABLE run_items').run();
  await env.DB.prepare('DROP TABLE runs').run();

  await cron({ ...env, ENCRYPTION_KEY: 'unusable' });
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first('n')).toBe(1);
  expect(log).toHaveBeenCalled();
});
