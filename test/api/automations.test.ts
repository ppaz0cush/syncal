import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineAction } from '../../src/worker/platform/definitions';
import { AppError } from '../../src/worker/platform/errors';
import { automationRegistry } from '../../src/worker/platform/registry';
import { alarmOf, DAY, HOUR, MINUTE, resetApp, runAlarm, signedIn, START } from '../helpers/app';
import { fakeAutomation, type FakeConfig } from '../helpers/fakes';

let call: Awaited<ReturnType<typeof signedIn>>;

beforeEach(async () => {
  await resetApp();
  call = await signedIn();
});

const PATH = '/automations/greeter';
const detail = async () => (await call('GET', PATH)).body;
const saveConfig = (config: unknown) => call('PUT', `${PATH}/config`, { config });
const saveSchedule = (schedule: unknown) => call('PUT', `${PATH}/schedule`, { schedule });
const row = () => env.DB.prepare(`SELECT * FROM automations WHERE id = 'greeter'`).first<Record<string, any>>();
const store = (config: string, version: number) =>
  env.DB.prepare(`UPDATE automations SET config = ?, config_version = ?`).bind(config, version).run();

const COMPLETE: FakeConfig = { greeting: 'Hello', connectionId: '' };
const INCOMPLETE: FakeConfig = { greeting: '', connectionId: '' };

describe('registration', () => {
  it('creates each automation once, disabled and with its defaults', async () => {
    fakeAutomation();
    const answers = await Promise.all([call('GET', '/automations'), call('GET', '/automations'), call('GET', PATH)]);
    expect(answers[0].body.automations).toEqual([
      {
        id: 'greeter',
        type: 'greeter',
        name: 'Greeter',
        description: 'Says hello.',
        enabled: false,
        schedule: { kind: 'daily', time: '06:00' },
        nextRunAt: null,
        followUpAt: null,
        lastRun: null,
        issues: [],
      },
    ]);
    expect(answers[2].body).toEqual({ ...answers[0].body.automations[0], config: COMPLETE, updatedAt: START });

    await saveConfig({ greeting: 'Welcome', connectionId: '' });
    fakeAutomation({ defaultConfig: { greeting: 'New default', connectionId: '' } });
    expect((await detail()).config.greeting).toBe('Welcome');
  });

  it('ignores stored automations that this version does not know, and keeps them', async () => {
    fakeAutomation({ type: 'retired' });
    await call('GET', '/automations');
    automationRegistry.delete('retired');
    fakeAutomation();
    expect((await call('GET', '/automations')).body.automations.map(({ id }: any) => id)).toEqual(['greeter']);
    expect((await call('GET', '/automations/retired')).status).toBe(404);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM automations').first('n')).toBe(2);
  });
});

describe('enabling', () => {
  it('is refused until the configuration is complete', async () => {
    fakeAutomation({ defaultConfig: INCOMPLETE });
    expect(await call('POST', `${PATH}/enable`)).toMatchObject({
      status: 409,
      body: { error: { code: 'not_ready', details: [{ code: 'greeting_missing' }] } },
    });
    expect(await detail()).toMatchObject({ enabled: false, issues: [{ code: 'greeting_missing' }] });

    await saveConfig(COMPLETE);
    expect((await call('POST', `${PATH}/enable`)).body).toMatchObject({ enabled: true, nextRunAt: START + 23 * HOUR });
  });

  it('lets the automation prepare itself once, or refuse', async () => {
    const onActivate = vi.fn(async (ctx) => ctx.setState({ since: ctx.now() }));
    fakeAutomation({ onActivate });
    onActivate.mockRejectedValueOnce(new AppError('no_access', 'Share the page first.', 409));
    expect((await call('POST', `${PATH}/enable`)).body.error.code).toBe('no_access');
    expect((await detail()).enabled).toBe(false);

    await call('POST', `${PATH}/enable`);
    await call('POST', `${PATH}/enable`);
    expect(onActivate).toHaveBeenCalledTimes(2);
    expect(JSON.parse((await row())!.state)).toEqual({ since: START });
  });

  it('fails when the configuration changes at the same moment', async () => {
    fakeAutomation({ onActivate: async () => void (await saveConfig(INCOMPLETE)) });
    expect((await call('POST', `${PATH}/enable`)).body.error.code).toBe('conflict');
    expect(await detail()).toMatchObject({ enabled: false, config: INCOMPLETE, nextRunAt: null });
  });
});

describe('configuration', () => {
  it('may be incomplete only while the automation is disabled', async () => {
    fakeAutomation();
    expect((await saveConfig(INCOMPLETE)).body).toMatchObject({ config: INCOMPLETE, issues: [{ code: 'greeting_missing' }] });
    await saveConfig(COMPLETE);
    await call('POST', `${PATH}/enable`);
    expect((await saveConfig(INCOMPLETE)).body.error).toMatchObject({
      code: 'not_ready',
      details: [{ code: 'greeting_missing' }],
    });
    expect(await detail()).toMatchObject({ enabled: true, config: COMPLETE });
    expect((await saveConfig({ ...COMPLETE, greeting: 'Welcome' })).body.config.greeting).toBe('Welcome');
  });

  it('is prepared again when it changes while the automation is enabled', async () => {
    const prepared: string[] = [];
    fakeAutomation({ onActivate: async ({ config }) => void prepared.push(config.greeting) });
    await saveConfig({ ...COMPLETE, greeting: 'Hi' });
    expect(prepared).toEqual([]);
    await call('POST', `${PATH}/enable`);
    await saveConfig({ ...COMPLETE, greeting: 'Welcome' });
    expect(prepared).toEqual(['Hi', 'Welcome']);
  });

  it('must have the right shape', async () => {
    fakeAutomation();
    expect((await saveConfig({ greeting: 1, connectionId: '' })).body.error).toMatchObject({
      code: 'invalid_input',
      details: [{ path: 'config.greeting' }],
    });
    expect((await call('PUT', `${PATH}/config`)).body.error.details).toMatchObject([{ path: 'config' }]);
    expect((await detail()).config).toEqual(COMPLETE);
  });

  it('is upgraded when it is read, but stays readable for the previous version of the app until it is saved', async () => {
    fakeAutomation();
    await detail();
    const old = { config: '{"hello":"Welcome"}', config_version: 1 };
    await store(old.config, old.config_version);
    const { run } = fakeAutomation({
      configVersion: 2,
      migrateConfig: ({ hello }: any, from) => (from === 1 ? { greeting: hello, connectionId: '' } : null),
    });

    expect(await detail()).toMatchObject({ config: { greeting: 'Welcome', connectionId: '' }, issues: [] });
    expect((await call('POST', `${PATH}/enable`)).status).toBe(200);
    await call('POST', `${PATH}/run`);
    await runAlarm('greeter');
    expect(run.mock.calls[0]![0].config).toEqual({ greeting: 'Welcome', connectionId: '' });
    expect(await row()).toMatchObject(old);

    await saveConfig(COMPLETE);
    expect(await row()).toMatchObject({ config: JSON.stringify(COMPLETE), config_version: 2 });
  });

  it('is never reset when it cannot be read, but can be saved again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeAutomation();
    await detail();
    await store('{"greeting":5}', 1);
    fakeAutomation({
      configVersion: 2,
      migrateConfig: () => {
        throw new Error('Bug');
      },
    });
    expect(await detail()).toMatchObject({ config: { greeting: 5 }, issues: [{ code: 'config_invalid' }] });
    expect(await row()).toMatchObject({ config: '{"greeting":5}', config_version: 1 });
    expect((await call('POST', `${PATH}/run`)).body.error.code).toBe('not_ready');

    expect((await saveConfig(COMPLETE)).body).toMatchObject({ config: COMPLETE, issues: [] });
    expect((await row())!.config_version).toBe(2);
  });

  it('is never touched when a newer version of the app has written it', async () => {
    fakeAutomation();
    await detail();
    await store('{"future":true}', 7);
    expect(await detail()).toMatchObject({ config: { future: true }, issues: [{ code: 'config_newer' }] });
    expect(await saveConfig(COMPLETE)).toMatchObject({ status: 409, body: { error: { code: 'config_newer' } } });
    expect((await call('POST', `${PATH}/enable`)).body.error.details).toMatchObject([{ code: 'config_newer' }]);
    expect(await row()).toMatchObject({ config: '{"future":true}', config_version: 7 });
  });
});

describe('schedule', () => {
  it('moves the next run and the alarm at once', async () => {
    fakeAutomation();
    await call('POST', `${PATH}/enable`);
    const change = async (schedule: unknown) => {
      const { body } = await saveSchedule(schedule);
      expect(await alarmOf('greeter')).toBe(body.nextRunAt);
      return body.nextRunAt;
    };
    expect(await change({ kind: 'daily', time: '08:30' })).toBe(START + 90 * MINUTE);
    expect(await change({ kind: 'weekly', days: [5], time: '07:00' })).toBe(START + 2 * DAY);
    expect(await change({ kind: 'interval', minutes: 15 })).toBe(START + 15 * MINUTE);
    expect(await change({ kind: 'manual' })).toBeNull();
  });

  it('can be prepared while the automation is disabled', async () => {
    fakeAutomation();
    expect((await saveSchedule({ kind: 'daily', time: '08:30' })).body).toMatchObject({
      schedule: { kind: 'daily', time: '08:30' },
      nextRunAt: null,
    });
    expect(await alarmOf('greeter')).toBeNull();
    expect((await call('POST', `${PATH}/enable`)).body.nextRunAt).toBe(START + 90 * MINUTE);
  });

  it('is validated', async () => {
    fakeAutomation();
    const { status, body } = await saveSchedule({ kind: 'daily', time: '25:00' });
    expect(status).toBe(400);
    expect(body.error.details).toMatchObject([{ path: 'schedule.time' }]);
  });

  it('follows the time zone of the app in all enabled automations', async () => {
    fakeAutomation();
    fakeAutomation({ type: 'second' });
    fakeAutomation({ type: 'disabled' });
    await call('POST', `${PATH}/enable`);
    await call('POST', '/automations/second/enable');

    expect((await call('PUT', '/settings', { timeZone: 'UTC' })).body).toEqual({ timeZone: 'UTC', retentionDays: 90 });
    const { body } = await call('GET', '/automations');
    expect(body.automations.map(({ nextRunAt }: any) => nextRunAt)).toEqual([START + 6 * HOUR, START + 6 * HOUR, null]);
    expect(await alarmOf('greeter')).toBe(START + 6 * HOUR);
    expect(await alarmOf('second')).toBe(START + 6 * HOUR);
    expect(await alarmOf('disabled')).toBeNull();
  });
});

describe('actions', () => {
  const act = (name: string, body?: unknown) => call('POST', `${PATH}/actions/${name}`, body);

  it('receive validated input and the current configuration, even an incomplete one', async () => {
    const greet = defineAction<FakeConfig, z.ZodObject<{ name: z.ZodString }>>(
      z.object({ name: z.string() }),
      async (ctx, { name }) => ({ text: `${ctx.config.greeting || '…'} ${name}`, zone: ctx.timeZone }),
    );
    fakeAutomation({ defaultConfig: INCOMPLETE, actions: { greet, nothing: defineAction(z.object({}), async () => {}) } });
    expect((await act('greet', { name: 'Ada' })).body).toEqual({ text: '… Ada', zone: 'Asia/Ho_Chi_Minh' });
    expect((await act('greet', { name: 1 })).body.error).toMatchObject({
      code: 'invalid_input',
      details: [{ path: 'name' }],
    });
    expect((await act('greet')).status).toBe(400);
    expect(await act('nothing')).toMatchObject({ status: 200, body: null });
    for (const name of ['unknown', 'constructor']) expect((await act(name)).body.error.code).toBe('not_found');
  });

  it('report expected errors in full and hide unexpected ones', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fakeAutomation({
      actions: {
        refuse: defineAction(z.object({}), async () => {
          throw new AppError('verification_pending', 'Too early.', 409, { verifyAfter: 5 });
        }),
        crash: defineAction(z.object({}), async () => {
          throw new Error('secret-token');
        }),
      },
    });
    expect(await act('refuse')).toMatchObject({
      status: 409,
      body: { error: { code: 'verification_pending', message: 'Too early.', details: { verifyAfter: 5 } } },
    });
    const crash = await act('crash');
    expect(crash).toMatchObject({ status: 500, body: { error: { code: 'internal_error' } } });
    expect(JSON.stringify(crash.body)).not.toContain('secret-token');
  });
});

describe('settings', () => {
  it('are changed one by one and validated', async () => {
    expect((await call('PUT', '/settings', { retentionDays: 30 })).body).toEqual({
      timeZone: 'Asia/Ho_Chi_Minh',
      retentionDays: 30,
    });
    expect((await call('PUT', '/settings', { timeZone: 'Mars/Base', retentionDays: 5 })).status).toBe(400);
    expect((await call('GET', '/settings')).body.retentionDays).toBe(30);
  });

  it('fall back to the default when a stored value is damaged', async () => {
    await call('PUT', '/settings', { timeZone: 'UTC', retentionDays: 30 });
    await env.DB.prepare(`UPDATE settings SET value = '{' WHERE key = 'timeZone'`).run();
    expect((await call('GET', '/settings')).body).toEqual({ timeZone: 'Asia/Ho_Chi_Minh', retentionDays: 30 });
  });
});
