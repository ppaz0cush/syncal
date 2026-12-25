import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EffectLedger, isReset, SETTLE_MS } from '../../src/worker/platform/effects';
import { IntegrationError } from '../../src/worker/platform/errors';

const refused = () => new IntegrationError('Test', 'invalid_request', 'not_applied', 'refused', 400);
const unclear = () => new IntegrationError('Test', 'timeout', 'unknown', 'timed out');
const request = { connection: 'c1' };

let now: number;
let ledger: EffectLedger;

beforeEach(() => {
  now = 1_800_000_000_000;
  ledger = new EffectLedger(env.DB, crypto.randomUUID(), () => now);
});

const execute = <T>(perform: () => Promise<T>, target = ledger) => target.executeOnce('k', { request, perform });
const makeUnclear = () => execute(() => Promise.reject(unclear()));
const verify = async <T>(lookup: () => Promise<T | null>) => (await ledger.verifyUnresolved(lookup))[0]?.outcome;

describe('executeOnce', () => {
  it('performs once and replays the stored result afterwards', async () => {
    const perform = vi.fn(async () => ({ id: 'task-1' }));
    expect(await execute(perform)).toEqual({ status: 'done', result: { id: 'task-1' }, replayed: false });
    expect(await execute(perform)).toEqual({ status: 'done', result: { id: 'task-1' }, replayed: true });
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it('lets only one of many concurrent executions perform', async () => {
    const perform = vi.fn(async () => {
      await scheduler.wait(20);
      return 1;
    });
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => execute(perform)));
    expect(perform).toHaveBeenCalledTimes(1);
    expect(outcomes.map((outcome) => outcome.status).toSorted()).toEqual(['done', ...Array(7).fill('unresolved')]);
  });

  it('may be repeated immediately after an explicit refusal', async () => {
    expect((await execute(() => Promise.reject(refused()))).status).toBe('failed');
    expect(await execute(async () => 2)).toMatchObject({ status: 'done', result: 2 });
  });

  it('is never repeated on its own after an unclear outcome, however much time passes', async () => {
    expect((await makeUnclear()).status).toBe('uncertain');
    now += 100 * SETTLE_MS;
    const perform = vi.fn(async () => 1);
    expect((await execute(perform)).status).toBe('unresolved');
    expect(perform).not.toHaveBeenCalled();
  });

  it('treats an unexpected exception during a write as unclear, not as failed', async () => {
    expect(await execute(() => Promise.reject(new TypeError('x')))).toMatchObject({
      status: 'uncertain',
      error: { code: 'internal_error' },
    });
  });
});

describe('verifyUnresolved', () => {
  it('waits until the original request can no longer be in flight', async () => {
    await makeUnclear();
    const lookup = vi.fn(async () => null);
    now += SETTLE_MS - 1;
    expect((await verify(lookup))?.status).toBe('waiting');
    expect(lookup).not.toHaveBeenCalled();
    now += 1;
    expect((await verify(lookup))?.status).toBe('absent');
  });

  it('adopts an effect that turns out to exist, using the stored request for the lookup', async () => {
    await makeUnclear();
    now += SETTLE_MS;
    const seen: unknown[] = [];
    await ledger.verifyUnresolved(async (record) => {
      seen.push(record.request);
      return { id: 'found' };
    });
    expect(seen).toEqual([request]);
    expect(await execute(async () => 'again')).toEqual({ status: 'done', result: { id: 'found' }, replayed: true });
  });

  it('allows another attempt only after the lookup proved the effect absent', async () => {
    await makeUnclear();
    now += SETTLE_MS;
    expect((await verify(() => Promise.reject(unclear())))?.status).toBe('uncertain');
    expect((await execute(async () => 3)).status).toBe('unresolved');
    expect((await verify(async () => null))?.status).toBe('absent');
    expect(await execute(async () => 3)).toMatchObject({ status: 'done', result: 3, replayed: false });
  });

  it('covers claims left behind by a crash', async () => {
    void execute(() => new Promise(() => {}));
    await vi.waitFor(async () => expect((await ledger.get('k'))?.state).toBe('claimed'));
    now += SETTLE_MS;
    expect(await verify(async () => 'first')).toEqual({ status: 'done', result: 'first' });
  });

  it('cannot release an effect twice when checks and executions overlap', async () => {
    await makeUnclear();
    now += SETTLE_MS;
    const perform = vi.fn(async () => 1);
    const slowLookup = async () => {
      await scheduler.wait(20);
      return null;
    };
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        await ledger.verifyUnresolved(slowLookup);
        await execute(perform);
      }),
    );
    expect(perform).toHaveBeenCalledTimes(1);
  });
});

describe('manual resolution', () => {
  it('refuses to release a claim whose request may still be in flight', async () => {
    await makeUnclear();
    expect(await ledger.markAbsent('k')).toBe(false);
    now += SETTLE_MS;
    expect(await ledger.markAbsent('k')).toBe(true);
    expect(await execute(async () => 9)).toMatchObject({ status: 'done', result: 9 });
  });

  it('never replaces or releases a completed effect', async () => {
    await execute(async () => 'original');
    await ledger.markDone('k', 'other');
    now += SETTLE_MS;
    expect(await ledger.markAbsent('k')).toBe(false);
    expect(await ledger.get('k')).toMatchObject({ state: 'done', result: 'original' });
  });
});

describe('reset', () => {
  it('makes only a completed effect possible again and keeps its row and result', async () => {
    expect(await ledger.reset('k')).toBe(false);
    await makeUnclear();
    expect(await ledger.reset('k')).toBe(false);
    await ledger.markDone('k', 'old');
    expect(await ledger.reset('k')).toBe(true);
    const record = (await ledger.get('k'))!;
    expect(record).toMatchObject({ state: 'failed', result: 'old', attempts: 1 });
    expect(isReset(record)).toBe(true);

    expect(await execute(async () => 'new')).toEqual({ status: 'done', result: 'new', replayed: false });
    expect(isReset((await ledger.get('k'))!)).toBe(false);
  });
});

describe('export and restore', () => {
  it('keeps completed and unclear effects from running again on another instance', async () => {
    await execute(async () => 'done');
    await ledger.executeOnce('unclear', { request, perform: () => Promise.reject(unclear()) });
    await ledger.executeOnce('refused', { request, perform: () => Promise.reject(refused()) });

    const restored = new EffectLedger(env.DB, crypto.randomUUID(), () => now);
    const entries = await ledger.exportEntries();
    expect(await restored.restoreEntries(entries)).toBe(2);
    expect(await restored.restoreEntries(entries)).toBe(0);

    const perform = vi.fn(async () => 1);
    expect((await restored.executeOnce('k', { request, perform })).status).toBe('done');
    expect((await restored.executeOnce('unclear', { request, perform })).status).toBe('unresolved');
    expect(perform).not.toHaveBeenCalled();
    expect((await restored.executeOnce('refused', { request, perform })).status).toBe('done');
  });

  it('never downgrades a completed effect', async () => {
    await execute(async () => 'done');
    await ledger.restoreEntries([{ key: 'k', state: 'uncertain', at: now }]);
    expect(await ledger.get('k')).toMatchObject({ state: 'done', result: 'done' });
  });

  it('looks for a restored attempt from the time it was made, not from a later refused one', async () => {
    const at = now;
    now += 30 * SETTLE_MS;
    await execute(() => Promise.reject(refused()));
    await ledger.restoreEntries([{ key: 'k', state: 'uncertain', request, at }]);
    const lookup = vi.fn(async (_record: { claimedAt: number }) => null);
    await ledger.verifyUnresolved(lookup);
    expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ claimedAt: at }));
  });

  it('can still verify an attempt that was exported by a clock that was ahead', async () => {
    await ledger.restoreEntries([{ key: 'k', state: 'uncertain', at: now + 1_000 * SETTLE_MS }]);
    now += SETTLE_MS;
    expect((await verify(async () => null))?.status).toBe('absent');
  });

  it('keeps the result of a reset effect, which tells the old one from a new one', async () => {
    await execute(async () => 'old');
    await ledger.reset('k');
    await ledger.restoreEntries([{ key: 'k', state: 'uncertain', at: now }]);
    expect(await ledger.get('k')).toMatchObject({ state: 'uncertain', result: 'old' });
  });
});

it('keeps the effects of different automations apart', async () => {
  await ledger.markDone('k', 1);
  expect(await new EffectLedger(env.DB, 'other', () => now).get('k')).toBeNull();
  expect([...(await ledger.getMany(['k', 'missing'])).keys()]).toEqual(['k']);
});
