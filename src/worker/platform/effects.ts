/**
 * Effect ledger: generic duplicate prevention for external side effects.
 *
 * External APIs without idempotency keys cannot offer true exactly-once delivery. The ledger gets as close as
 * possible: it records the intent in D1 *before* the call and the outcome *after* it, so a crash or an unclear
 * response is always visible and is verified against the external service before anything is repeated.
 *
 *   executeOnce   (new or failed) ──> claimed ──ok──────────────> done       never repeated by itself
 *                                        ├──refused by service──> failed     certainly not applied, may be executed again
 *                                        ├──outcome unknown─────> uncertain
 *                                        └──crash───────────────> claimed    left behind, handled like uncertain
 *
 *   verify        (uncertain or left behind, after SETTLE_MS) ──found──> done
 *                                                             ├──absent─> failed
 *                                                             └──lookup failed──> uncertain
 *
 *   reset         done ──the user wants it to be possible again──> failed
 *
 * `verify` never performs the effect. Whether it is still wanted is decided afterwards by the automation, because
 * its input may have changed in the meantime.
 *
 * Rows are permanent, even after a reset. Never prune this table and never change the key format of an existing automation.
 */
import { IntegrationError, toSafeError, type SafeError } from './errors';

/**
 * How long to wait before an unclear call is looked up. It must exceed the longest possible in-flight request,
 * otherwise a slow but successful create could be missed and repeated.
 */
export const SETTLE_MS = 10 * 60_000;

export type EffectState = 'claimed' | 'done' | 'failed' | 'uncertain';

export interface EffectRecord<Request = unknown, Result = unknown> {
  key: string;
  state: EffectState;
  /** What the latest attempt tried to do, as passed to executeOnce. */
  request: Request | null;
  result: Result | null;
  error: SafeError | null;
  claimedAt: number;
  updatedAt: number;
  attempts: number;
  verifyAttempts: number;
  /** For claimed and uncertain effects: the earliest time for verification or manual resolution. */
  verifyAfter: number | null;
}

/** Stored as an error code, so that older versions treat a reset effect as one that may be executed again. */
const RESET = 'reset';

/** True until the effect is executed again. Its `result` is still the one from before the reset. */
export function isReset(record: EffectRecord): boolean {
  return record.state === 'failed' && record.error?.code === RESET;
}

export type ExecuteOutcome<Result> =
  /** `replayed` is true when it had been done before and nothing was performed now. */
  | { status: 'done'; result: Result; replayed: boolean }
  | { status: 'failed'; error: SafeError; cause: unknown }
  | { status: 'uncertain'; error: SafeError; verifyAfter: number; cause: unknown }
  /** An earlier attempt is still running or unclear. Nothing was performed. */
  | { status: 'unresolved'; verifyAfter: number };

export type VerifyOutcome<Result> =
  | { status: 'done'; result: Result }
  /** It does not exist. The effect may be executed again. */
  | { status: 'absent' }
  /** The lookup failed, so nothing is known yet. */
  | { status: 'uncertain'; error: SafeError; cause: unknown }
  /** Too early to tell, or somebody else is handling it. */
  | { status: 'waiting'; verifyAfter: number };

/**
 * Looks an effect up in the external service. Return null only when it certainly does not exist, and throw when that
 * cannot be determined, for example because a result list was cut off.
 */
export type EffectLookup<Request, Result> = (record: EffectRecord<Request, Result>) => Promise<Result | null>;

export interface LedgerEntry {
  key: string;
  state: 'done' | 'uncertain';
  request?: unknown;
  result?: unknown;
  at: number;
}

interface EffectRow {
  key: string;
  state: EffectState;
  claim_token: string;
  claimed_at: number;
  attempts: number;
  verify_attempts: number;
  request: string | null;
  result: string | null;
  error_code: string | null;
  error_message: string | null;
  updated_at: number;
}

const COLUMNS =
  'key, state, claim_token, claimed_at, attempts, verify_attempts, request, result, error_code, error_message, updated_at';

function parse<T>(json: string | null): T | null {
  return json === null ? null : (JSON.parse(json) as T);
}

function toRecord<Request, Result>(row: EffectRow): EffectRecord<Request, Result> {
  const open = row.state === 'claimed' || row.state === 'uncertain';
  return {
    key: row.key,
    state: row.state,
    request: parse<Request>(row.request),
    result: parse<Result>(row.result),
    error: row.error_code === null ? null : { code: row.error_code, message: row.error_message ?? '' },
    claimedAt: row.claimed_at,
    updatedAt: row.updated_at,
    attempts: row.attempts,
    verifyAttempts: row.verify_attempts,
    verifyAfter: open ? row.claimed_at + SETTLE_MS : null,
  };
}

export class EffectLedger {
  constructor(
    private readonly db: D1Database,
    private readonly automationId: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** Performs the effect at most once per key across retries, restarts and concurrent executions. */
  async executeOnce<Result>(
    key: string,
    effect: {
      /** Stored with the claim. Include everything `verify` needs, such as the connection that was used. */
      request: unknown;
      /** Performs the side effect once. Must not retry internally. */
      perform: () => Promise<Result>;
    },
  ): Promise<ExecuteOutcome<Result>> {
    const token = crypto.randomUUID();
    if (!(await this.claim(key, token, effect.request))) {
      const row = await this.row(key);
      if (row?.state === 'done') {
        return { status: 'done', result: parse<Result>(row.result) as Result, replayed: true };
      }
      return { status: 'unresolved', verifyAfter: (row?.claimed_at ?? this.now()) + SETTLE_MS };
    }

    let result: Result;
    try {
      result = await effect.perform();
    } catch (cause) {
      const error = toSafeError(cause);
      // Only an explicit refusal proves that nothing happened. Everything else must be verified first.
      const refused = cause instanceof IntegrationError && cause.outcome === 'not_applied';
      await this.settle(key, token, refused ? 'failed' : 'uncertain', error);
      if (refused) return { status: 'failed', error, cause };
      return { status: 'uncertain', error, verifyAfter: this.now() + SETTLE_MS, cause };
    }
    await this.recordSuccess(key, result);
    return { status: 'done', result, replayed: false };
  }

  /** Settles one unclear effect by looking it up. Never performs it. */
  async verify<Request, Result>(
    record: EffectRecord<Request, Result>,
    lookup: EffectLookup<Request, Result>,
  ): Promise<VerifyOutcome<Result>> {
    const row = await this.row(record.key);
    if (row?.state === 'done') return { status: 'done', result: parse<Result>(row.result) as Result };
    if (!row || row.state === 'failed') return { status: 'absent' };
    const verifyAfter = row.claimed_at + SETTLE_MS;
    if (this.now() < verifyAfter) return { status: 'waiting', verifyAfter };

    // Taking a new token makes sure that of several concurrent checks only the last one can release the effect.
    const token = crypto.randomUUID();
    const taken = await this.db
      .prepare(
        `UPDATE effects SET state = 'uncertain', claim_token = ?3, verify_attempts = verify_attempts + 1, updated_at = ?4
         WHERE automation_id = ?1 AND key = ?2 AND claim_token = ?5 AND state IN ('claimed', 'uncertain')`,
      )
      .bind(this.automationId, record.key, token, this.now(), row.claim_token)
      .run();
    if (taken.meta.changes === 0) return { status: 'waiting', verifyAfter: this.now() + SETTLE_MS };

    let found: Result | null;
    try {
      found = await lookup(toRecord<Request, Result>(row));
    } catch (cause) {
      const error = toSafeError(cause);
      await this.settle(record.key, token, 'uncertain', error);
      return { status: 'uncertain', error, cause };
    }
    if (found !== null) {
      await this.recordSuccess(record.key, found);
      return { status: 'done', result: found };
    }
    const released = await this.settle(record.key, token, 'failed', {
      code: 'verified_missing',
      message: 'The last attempt had no effect. It can be repeated.',
    });
    return released ? { status: 'absent' } : { status: 'waiting', verifyAfter: this.now() + SETTLE_MS };
  }

  /** Call this at the start of a run, before deciding what to do. */
  async verifyUnresolved<Request, Result>(
    lookup: EffectLookup<Request, Result>,
  ): Promise<{ record: EffectRecord<Request, Result>; outcome: VerifyOutcome<Result> }[]> {
    const checked = [];
    for (const record of await this.listUnresolved<Request, Result>()) {
      checked.push({ record, outcome: await this.verify(record, lookup) });
    }
    return checked;
  }

  async get<Request, Result>(key: string): Promise<EffectRecord<Request, Result> | null> {
    const row = await this.row(key);
    return row ? toRecord<Request, Result>(row) : null;
  }

  async getMany<Request, Result>(keys: string[]): Promise<Map<string, EffectRecord<Request, Result>>> {
    const found = new Map<string, EffectRecord<Request, Result>>();
    if (keys.length === 0) return found;
    const { results } = await this.db
      .prepare(`SELECT ${COLUMNS} FROM effects WHERE automation_id = ?1 AND key IN (SELECT value FROM json_each(?2))`)
      .bind(this.automationId, JSON.stringify(keys))
      .all<EffectRow>();
    for (const row of results) found.set(row.key, toRecord(row));
    return found;
  }

  /** Unclear outcomes and claims that are active or were left behind by a crash, oldest first. */
  async listUnresolved<Request, Result>(): Promise<EffectRecord<Request, Result>[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${COLUMNS} FROM effects
         WHERE automation_id = ?1 AND state IN ('claimed', 'uncertain') ORDER BY claimed_at, key`,
      )
      .bind(this.automationId)
      .all<EffectRow>();
    return results.map((row) => toRecord(row));
  }

  /** Records that the effect exists, for example because the user confirmed it. Never overwrites `done`. */
  async markDone(key: string, result: unknown): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO effects (automation_id, key, state, claim_token, claimed_at, result, created_at, updated_at)
         VALUES (?1, ?2, 'done', ?3, ?4, ?5, ?4, ?4)
         ON CONFLICT (automation_id, key) DO UPDATE SET
           state = 'done', claim_token = excluded.claim_token, result = excluded.result,
           error_code = NULL, error_message = NULL, updated_at = excluded.updated_at
         WHERE effects.state <> 'done'`,
      )
      .bind(this.automationId, key, crypto.randomUUID(), this.now(), JSON.stringify(result ?? null))
      .run();
  }

  /**
   * The user confirmed that an unclear effect does not exist, so it may be executed again. Returns false when there is
   * nothing to release or the original request could still be in flight.
   */
  async markAbsent(key: string): Promise<boolean> {
    const { meta } = await this.db
      .prepare(
        `UPDATE effects SET state = 'failed', claim_token = ?3, error_code = 'confirmed_missing',
           error_message = 'Confirmed as missing. It can be repeated.', updated_at = ?4
         WHERE automation_id = ?1 AND key = ?2 AND state IN ('claimed', 'uncertain') AND claimed_at <= ?5`,
      )
      .bind(this.automationId, key, crypto.randomUUID(), this.now(), this.now() - SETTLE_MS)
      .run();
    return meta.changes > 0;
  }

  /**
   * The user wants a completed effect to be possible once more. This performs nothing. The result is kept, because a
   * later lookup must be able to tell the old effect from a new one. Returns false when the effect is not completed.
   */
  async reset(key: string): Promise<boolean> {
    const { meta } = await this.db
      .prepare(
        `UPDATE effects SET state = 'failed', claim_token = ?3, error_code = ?4,
           error_message = 'Reset by the user. It can be repeated.', updated_at = ?5
         WHERE automation_id = ?1 AND key = ?2 AND state = 'done'`,
      )
      .bind(this.automationId, key, crypto.randomUUID(), RESET, this.now())
      .run();
    return meta.changes > 0;
  }

  /** Everything needed to keep operations from being repeated after a restore. Failed effects may run again anyway. */
  async exportEntries(): Promise<LedgerEntry[]> {
    const { results } = await this.db
      .prepare(`SELECT ${COLUMNS} FROM effects WHERE automation_id = ?1 AND state <> 'failed' ORDER BY key`)
      .bind(this.automationId)
      .all<EffectRow>();
    return results.map((row) => ({
      key: row.key,
      state: row.state === 'done' ? 'done' : 'uncertain',
      request: parse(row.request),
      result: parse(row.result),
      at: row.state === 'done' ? row.updated_at : row.claimed_at,
    }));
  }

  /**
   * Merges exported entries and returns how many were added or upgraded. Existing knowledge wins, except that a
   * restored `done` settles an effect that is failed or unclear here, and a restored unclear attempt has to be verified
   * before a failed one is repeated. For that, its time and the result of an effect that was reset here are kept.
   */
  async restoreEntries(entries: LedgerEntry[]): Promise<number> {
    let changed = 0;
    for (let start = 0; start < entries.length; start += 500) {
      const batch = entries.slice(start, start + 500).map((entry) =>
        this.db
          .prepare(
            `INSERT INTO effects
               (automation_id, key, state, claim_token, claimed_at, request, result, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?5, ?5)
             ON CONFLICT (automation_id, key) DO UPDATE SET
               state = excluded.state, claim_token = excluded.claim_token, claimed_at = excluded.claimed_at,
               request = excluded.request,
               result = CASE WHEN excluded.state = 'uncertain' AND excluded.result = 'null' THEN effects.result
                 ELSE excluded.result END,
               error_code = NULL, error_message = NULL, updated_at = excluded.updated_at
             WHERE (excluded.state = 'done' AND effects.state <> 'done')
                OR (excluded.state = 'uncertain' AND effects.state = 'failed')`,
          )
          .bind(
            this.automationId,
            entry.key,
            entry.state,
            crypto.randomUUID(),
            // A time in the future would keep an unclear attempt from ever being verified.
            Math.min(entry.at, this.now()),
            JSON.stringify(entry.request ?? null),
            JSON.stringify(entry.result ?? null),
          ),
      );
      for (const result of await this.db.batch(batch)) changed += result.meta.changes;
    }
    return changed;
  }

  private row(key: string): Promise<EffectRow | null> {
    return this.db
      .prepare(`SELECT ${COLUMNS} FROM effects WHERE automation_id = ?1 AND key = ?2`)
      .bind(this.automationId, key)
      .first<EffectRow>();
  }

  /** Atomically takes a key that is new or known to have had no effect. */
  private async claim(key: string, token: string, request: unknown): Promise<boolean> {
    const row = await this.db
      .prepare(
        `INSERT INTO effects (automation_id, key, state, claim_token, claimed_at, request, created_at, updated_at)
         VALUES (?1, ?2, 'claimed', ?3, ?4, ?5, ?4, ?4)
         ON CONFLICT (automation_id, key) DO UPDATE SET
           state = 'claimed', claim_token = excluded.claim_token, claimed_at = excluded.claimed_at,
           request = excluded.request, attempts = effects.attempts + 1, error_code = NULL, error_message = NULL,
           updated_at = excluded.updated_at
         WHERE effects.state = 'failed'
         RETURNING claim_token`,
      )
      .bind(this.automationId, key, token, this.now(), JSON.stringify(request ?? null))
      .first<{ claim_token: string }>();
    return row?.claim_token === token;
  }

  /** Leaves an open state. Only the current holder of the claim can do this. */
  private async settle(key: string, token: string, state: 'failed' | 'uncertain', error: SafeError): Promise<boolean> {
    const { meta } = await this.db
      .prepare(
        `UPDATE effects SET state = ?4, error_code = ?5, error_message = ?6, updated_at = ?7
         WHERE automation_id = ?1 AND key = ?2 AND claim_token = ?3 AND state IN ('claimed', 'uncertain')`,
      )
      .bind(this.automationId, key, token, state, error.code, error.message, this.now())
      .run();
    return meta.changes > 0;
  }

  /**
   * A confirmed success is the truth whoever holds the claim, so no token is required. If every attempt to save it
   * fails, the claim stays behind and is verified later, which finds the effect instead of repeating it.
   */
  private async recordSuccess(key: string, result: unknown): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.markDone(key, result);
        return;
      } catch (error) {
        if (attempt >= 4) throw error;
        await scheduler.wait(200 * 2 ** attempt);
      }
    }
  }
}
