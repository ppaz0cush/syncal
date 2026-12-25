import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ExportFile } from '../../src/shared/api';
import { EffectLedger } from '../../src/worker/platform/effects';
import { alarmOf, DAY, HOUR, resetApp, signedIn, START } from '../helpers/app';
import { fakeAutomation, fakeIntegration } from '../helpers/fakes';

let call: Awaited<ReturnType<typeof signedIn>>;

const notesSchema = z.array(z.string());

/** An automation with data of its own: a list of notes. */
const withNotes = (overrides: Parameters<typeof fakeAutomation>[0] = {}) =>
  fakeAutomation({
    exportData: async (ctx) => (await ctx.getState()).notes ?? [],
    importData: async (ctx, data, { dryRun }) => {
      const own = ((await ctx.getState()).notes ?? []) as string[];
      const added = notesSchema.parse(data).filter((note) => !own.includes(note));
      if (!dryRun && added.length > 0) await ctx.setState({ notes: [...own, ...added] });
      return { changes: added.length > 0 ? [`${added.length} notes added`] : [], warnings: [] };
    },
    ...overrides,
  });

async function fresh() {
  await resetApp();
  call = await signedIn();
  fakeIntegration();
  withNotes();
}

beforeEach(fresh);

const ledger = () => new EffectLedger(env.DB, 'greeter');
const exported = async (): Promise<ExportFile> => (await call('GET', '/export')).body;
const load = async (file: unknown, dryRun = false) => (await call('POST', '/import', { file, dryRun })).body;
const detail = async () => (await call('GET', '/automations/greeter')).body;
const saveConfig = (config: unknown) => call('PUT', '/automations/greeter/config', { config });

/** Everything in the database that an import could touch. */
async function snapshot() {
  const tables = ['settings', 'automations', 'connections', 'effects', 'runs'];
  const results = await env.DB.batch(tables.map((table) => env.DB.prepare(`SELECT * FROM ${table}`)));
  return Object.fromEntries(tables.map((table, index) => [table, results[index]!.results]));
}

/** A file with one automation, as another installation would export it. */
const file = (automation: Partial<ExportFile['automations'][number]> = {}, rest: Partial<ExportFile> = {}): ExportFile => ({
  format: 'syncal-export',
  version: 1,
  exportedAt: START,
  settings: {},
  connections: [],
  automations: [
    {
      id: 'greeter',
      type: 'greeter',
      schedule: { kind: 'daily', time: '06:00' },
      config: { greeting: 'Hello', connectionId: '' },
      configVersion: 1,
      effects: [],
      ...automation,
    },
  ],
  ...rest,
});

describe('moving to a new installation', () => {
  async function fill(): Promise<ExportFile> {
    const connection = await call('POST', '/connections', {
      integration: 'mailbox',
      name: 'Personal',
      credentials: { token: 'top-secret', server: 's' },
    });
    await saveConfig({ greeting: 'Welcome', connectionId: connection.body.id });
    await call('PUT', '/automations/greeter/schedule', { schedule: { kind: 'interval', minutes: 30 } });
    await call('PUT', '/settings', { timeZone: 'Europe/Berlin', retentionDays: 30 });
    await call('POST', '/automations/greeter/enable');
    await env.DB.prepare(`UPDATE automations SET state = '{"notes":["a","b"]}'`).run();
    await ledger().restoreEntries([
      { key: 'finished', state: 'done', request: { to: 'x' }, result: { id: 7 }, at: 1 },
      { key: 'unclear', state: 'uncertain', request: { to: 'y' }, result: null, at: 2 },
    ]);
    return exported();
  }

  it('restores everything except secrets, enabled states and history', async () => {
    const source = await fill();
    expect(JSON.stringify(source)).not.toContain('top-secret');

    await fresh();
    const before = await snapshot();
    const preview = await load(source, true);
    await detail();
    expect(preview).toEqual({
      dryRun: true,
      changes: [
        'Time zone: Asia/Ho_Chi_Minh → Europe/Berlin',
        'Days to keep history: 90 → 30',
        'Greeter: schedule Daily at 06:00 → Every 30 min',
        'Greeter: configuration replaced',
        'Greeter: 2 records of earlier operations added, so that they are not repeated',
        'Greeter: 2 notes added',
      ],
      warnings: [
        'Connection "Personal" (Mailbox): files contain no credentials. Add the connection again.',
        'Greeter: the configuration uses connections that do not exist here ("Personal"). Select others.',
      ],
    });
    // Loading an automation creates its row, but nothing else may have happened.
    expect({ ...(await snapshot()), automations: [] }).toEqual({ ...before, automations: [] });
    expect(await detail()).toMatchObject({ enabled: false, config: { greeting: 'Hello' } });

    expect(await load(source)).toEqual({ ...preview, dryRun: false });
    const { exportedAt, ...content } = await exported();
    expect(exportedAt).toBe(START);
    expect({ ...content, connections: source.connections }).toEqual({ ...source, exportedAt: undefined });
    expect(await detail()).toMatchObject({ enabled: false, nextRunAt: null, issues: [{ code: 'connection_missing' }] });
    expect(await alarmOf('greeter')).toBeNull();

    // Nothing left to do. The warnings stay, because the user still has to act.
    expect(await load(source)).toEqual({ dryRun: false, changes: [], warnings: preview.warnings });
  });

  it('changes nothing when the file comes from the same installation', async () => {
    const source = await fill();
    const before = await snapshot();
    expect(await load(source)).toEqual({ dryRun: false, changes: [], warnings: [] });
    expect(await snapshot()).toEqual(before);
  });
});

describe('merging', () => {
  it('never downgrades what is known about earlier operations', async () => {
    await ledger().restoreEntries([
      { key: 'done-here', state: 'done', result: 'mine', at: 1 },
      { key: 'unclear-here', state: 'uncertain', at: 1 },
    ]);
    const at = 2;
    const effects = [
      { key: 'done-here', state: 'uncertain' as const, request: null, result: null, at },
      { key: 'unclear-here', state: 'done' as const, request: null, result: 'found', at },
      { key: 'new', state: 'done' as const, request: null, result: null, at },
    ];
    const { changes } = await load(file({ effects }));
    expect(changes).toEqual([expect.stringContaining('2 records of earlier operations')]);
    const records = await ledger().getMany(['done-here', 'unclear-here', 'new']);
    expect([...records.values()].map(({ key, state, result }) => [key, state, result])).toEqual(
      expect.arrayContaining([
        ['done-here', 'done', 'mine'],
        ['unclear-here', 'done', 'found'],
        ['new', 'done', null],
      ]),
    );
  });

  it('keeps an enabled automation ready to run', async () => {
    await call('POST', '/automations/greeter/enable');
    const incomplete = await load(file({ config: { greeting: '', connectionId: '' } }));
    expect(incomplete).toMatchObject({ changes: [], warnings: [expect.stringContaining('current configuration was kept')] });
    expect(await detail()).toMatchObject({ enabled: true, config: { greeting: 'Hello' }, issues: [] });

    const schedule = { kind: 'interval', minutes: 60 } as const;
    await load(file({ config: { greeting: 'Welcome', connectionId: '' }, schedule }));
    expect(await detail()).toMatchObject({ enabled: true, config: { greeting: 'Welcome' }, nextRunAt: START + HOUR });
    expect(await alarmOf('greeter')).toBe(START + HOUR);
  });

  it('prepares an enabled automation for the new configuration, after its data was added', async () => {
    const prepared: unknown[] = [];
    withNotes({ onActivate: async (ctx) => void prepared.push([ctx.config.greeting, (await ctx.getState()).notes]) });
    const other = file({ config: { greeting: 'Welcome', connectionId: '' }, data: ['a note'] });
    await load(other, true);
    await call('POST', '/automations/greeter/enable');
    await load(other, true);
    expect(prepared).toEqual([['Hello', undefined]]);
    await load(other);
    expect(prepared.slice(1)).toEqual([['Welcome', ['a note']]]);
  });

  it('applies a new time zone to the running schedules', async () => {
    await call('POST', '/automations/greeter/enable');
    await load(file({}, { settings: { timeZone: 'UTC' } }));
    expect((await detail()).nextRunAt).toBe(START + 6 * HOUR);
    expect(await alarmOf('greeter')).toBe(START + 6 * HOUR);
  });

  it('does not enable anything', async () => {
    await load(file({ schedule: { kind: 'interval', minutes: 60 } }));
    expect(await detail()).toMatchObject({ enabled: false, nextRunAt: null });
  });
});

describe('files from other versions', () => {
  it('upgrades an old configuration', async () => {
    withNotes({
      configVersion: 2,
      migrateConfig: (config: any) => ({ greeting: config.hello, connectionId: '' }),
    });
    await load(file({ config: { hello: 'Welcome' }, configVersion: 1 }));
    expect((await detail()).config).toEqual({ greeting: 'Welcome', connectionId: '' });
  });

  it('skips what it does not understand and says so', async () => {
    const future = file({ config: { future: true }, configVersion: 9, data: ['a'] }, { version: 2 });
    future.automations.push({ ...future.automations[0]!, id: 'unknown', type: 'unknown' });
    const { changes, warnings } = await load({ ...future, somethingNew: 1 });
    expect(changes).toEqual(['Greeter: 1 notes added']);
    expect(warnings).toEqual([
      expect.stringContaining('newer version of syncal'),
      expect.stringContaining('from a newer version of syncal and was skipped'),
      expect.stringContaining('Unknown automation "unknown"'),
    ]);
    expect((await detail()).config).toEqual({ greeting: 'Hello', connectionId: '' });
  });

  it('keeps and exports a newer configuration that is stored here', async () => {
    await detail();
    await env.DB.prepare(`UPDATE automations SET config = '{"future":true}', config_version = 7`).run();
    expect((await load(file({ config: { greeting: 'Old', connectionId: '' } }))).warnings).toEqual([
      expect.stringContaining('was kept'),
    ]);
    expect((await exported()).automations[0]).toMatchObject({ config: { future: true }, configVersion: 7 });
  });
});

describe('invalid files', () => {
  it('are refused as a whole', async () => {
    await detail();
    const before = await snapshot();
    const settings = { retentionDays: 7 };
    const twice = file({}, { settings });
    const effect = { key: 'k', state: 'uncertain' as const, request: null, result: null };
    twice.automations.push(twice.automations[0]!);
    const invalid: [unknown, string][] = [
      [{ ...file(), format: 'something-else' }, 'file.format'],
      [file({ schedule: { kind: 'daily', time: '25:00' } }, { settings }), 'file.automations.0.schedule.time'],
      [file({ data: ['a', 1] }, { settings }), 'file.automations.0.data.1'],
      [twice, 'file.automations.1.type'],
      [{ ...file(), exportedAt: 9e15 }, 'file.exportedAt'],
      [file({ effects: [{ ...effect, at: -1 }] }), 'file.automations.0.effects.0.at'],
      [file({ effects: [{ ...effect, at: 9e15 }] }), 'file.automations.0.effects.0.at'],
    ];
    for (const dryRun of [true, false]) {
      for (const [content, path] of invalid) {
        expect((await load(content, dryRun)).error).toMatchObject({ code: 'invalid_input', details: [{ path }] });
      }
    }
    expect(await snapshot()).toEqual(before);
  });
});

it('imports a large ledger', async () => {
  const effects = Array.from({ length: 2500 }, (_, i) => ({
    key: `effect-${i}`,
    state: 'done' as const,
    request: { text: 'x'.repeat(200) },
    result: { id: i },
    at: START - DAY,
  }));
  const { changes } = await load(file({ effects }));
  expect(changes).toEqual([expect.stringContaining('2500 records')]);
  expect((await exported()).automations[0]!.effects).toHaveLength(2500);
});
