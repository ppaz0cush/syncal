/**
 * The life of a run in D1: queued -> running -> finished. D1 is the only source of truth, and every transition is a
 * single statement or batch, so that a crash at any point leaves a state from which the runner can continue.
 */
import type { RunCounts, RunStatus, RunTrigger, StartRunResult } from '../../shared/api';
import { nextRunAfter } from '../../shared/schedule';
import type { Automation } from './automations';
import type { RunItemInput } from './definitions';
import type { SafeError } from './errors';
import type { FollowUpPlan } from './follow-up';
import { RUN_COLUMNS, toRunInfo, type RunRow } from './runs';

export interface NewRun {
  automationId: string;
  trigger: RunTrigger;
  /** JSON, or null for a normal run without specific input. */
  input: string | null;
  retryOf: string | null;
}

/** Adds a run, or returns the one that is already queued or running. */
export async function enqueue(db: D1Database, run: NewRun): Promise<StartRunResult> {
  const [inserted, active] = await db.batch<RunRow>([
    db
      .prepare(
        // The unique index refuses a second queued run.
        `INSERT INTO runs (id, automation_id, trigger, status, input, retry_of, queued_at)
         SELECT ?1, ?2, ?3, 'queued', ?4, ?5, ?6
         WHERE NOT EXISTS (SELECT 1 FROM runs WHERE automation_id = ?2 AND status = 'running')
         ON CONFLICT DO NOTHING`,
      )
      .bind(crypto.randomUUID(), run.automationId, run.trigger, run.input, run.retryOf, Date.now()),
    db
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM runs WHERE automation_id = ?1 AND status = 'running'
         UNION ALL SELECT ${RUN_COLUMNS} FROM runs WHERE automation_id = ?1 AND status = 'queued'`,
      )
      .bind(run.automationId),
  ]);
  return { run: toRunInfo(active!.results[0]!), created: inserted!.meta.changes > 0 };
}

/** When the runner has to act next. 0 means that something is waiting already; null means never. */
export async function nextDue(db: D1Database, automationId: string): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT
         EXISTS (SELECT 1 FROM runs WHERE automation_id = ?1 AND status = 'queued')
           OR EXISTS (SELECT 1 FROM runs WHERE automation_id = ?1 AND status = 'running') AS waiting,
         CASE WHEN enabled = 1 THEN next_run_at END AS next_run_at,
         follow_up_at
       FROM automations WHERE id = ?1`,
    )
    .bind(automationId)
    .first<{ waiting: number; next_run_at: number | null; follow_up_at: number | null }>();
  if (!row) return null;
  if (row.waiting) return 0;
  const times = [row.next_run_at, row.follow_up_at].filter((time) => time !== null);
  return times.length > 0 ? Math.min(...times) : null;
}

export function findRunning(db: D1Database, automationId: string): Promise<RunRow | null> {
  return db
    .prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE automation_id = ?1 AND status = 'running'`)
    .bind(automationId)
    .first<RunRow>();
}

/**
 * Starts the next piece of work, if any: a queued run, else a due slot of the schedule, else a due follow-up. The slot
 * moves on in the same transaction, so it is never lost and never used twice. However many slots were missed, they
 * result in one run.
 */
export async function takeNext(db: D1Database, automation: Automation, timeZone: string): Promise<RunRow | null> {
  const { row, schedule } = automation;
  const now = Date.now();
  const slot = row.enabled && row.next_run_at !== null && row.next_run_at <= now ? row.next_run_at : null;
  let nextSlot: number | null = null;
  if (slot !== null) {
    // Counted from the slot, so that intervals do not drift.
    nextSlot = nextRunAfter(schedule, slot, timeZone);
    if (nextSlot !== null && nextSlot <= now) nextSlot = nextRunAfter(schedule, now, timeZone);
  }

  const queued = await db
    .prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE automation_id = ?1 AND status = 'queued'`)
    .bind(row.id)
    .first<RunRow>();
  if (queued) {
    const start = db
      .prepare(`UPDATE runs SET status = 'running', started_at = ?2 WHERE id = ?1 AND status = 'queued'`)
      .bind(queued.id, now);
    // A normal run does everything the due slot would do.
    const absorb = slot !== null && queued.input === null;
    await db.batch(
      absorb
        ? [
            start,
            db
              .prepare('UPDATE automations SET next_run_at = ?3 WHERE id = ?1 AND next_run_at = ?2')
              .bind(row.id, slot, nextSlot),
          ]
        : [start],
    );
    return getStarted(db, queued.id);
  }

  const id = crypto.randomUUID();
  if (slot !== null) {
    await db.batch([
      db
        .prepare(
          `INSERT INTO runs (id, automation_id, trigger, status, scheduled_for, queued_at, started_at)
           SELECT ?1, id, 'schedule', 'running', next_run_at, ?4, ?4 FROM automations
           WHERE id = ?2 AND enabled = 1 AND next_run_at = ?3
           ON CONFLICT DO NOTHING`,
        )
        .bind(id, row.id, slot, now),
      db
        .prepare(
          `UPDATE automations SET next_run_at = ?3
           WHERE id = ?1 AND next_run_at = ?2 AND EXISTS (SELECT 1 FROM runs WHERE id = ?4)`,
        )
        .bind(row.id, slot, nextSlot, id),
    ]);
    return getStarted(db, id);
  }

  if (row.follow_up_at !== null && row.follow_up_at <= now) {
    await db.batch([
      db
        .prepare(
          `INSERT INTO runs (id, automation_id, trigger, status, input, scheduled_for, queued_at, started_at)
           SELECT ?1, id, 'follow_up', 'running', follow_up_input, follow_up_at, ?4, ?4 FROM automations
           WHERE id = ?2 AND follow_up_at = ?3
           ON CONFLICT DO NOTHING`,
        )
        .bind(id, row.id, row.follow_up_at, now),
      db
        .prepare(
          `UPDATE automations SET follow_up_at = NULL, follow_up_input = NULL
           WHERE id = ?1 AND follow_up_at = ?2 AND EXISTS (SELECT 1 FROM runs WHERE id = ?3)`,
        )
        .bind(row.id, row.follow_up_at, id),
    ]);
    return getStarted(db, id);
  }
  return null;
}

function getStarted(db: D1Database, id: string): Promise<RunRow | null> {
  return db
    .prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?1 AND status = 'running'`)
    .bind(id)
    .first<RunRow>();
}

export async function addItem(db: D1Database, runId: string, seq: number, item: RunItemInput): Promise<void> {
  await db
    .prepare('INSERT INTO run_items (run_id, seq, key, title, status, message, url) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
    .bind(runId, seq, item.key, item.title, item.status, item.message ?? null, item.url ?? null)
    .run();
}

export interface RunResult {
  status: Exclude<RunStatus, 'queued' | 'running'>;
  summary: string | null;
  counts: RunCounts;
  error: SafeError | null;
}

/**
 * Stores the result together with its consequence for the pending follow-up.
 *
 * `wasEnabled` is the state when the run began: disabling the automation in the meantime cancels the follow-up.
 */
export async function finishRun(
  db: D1Database,
  run: RunRow,
  result: RunResult,
  followUp: FollowUpPlan | null,
  wasEnabled: boolean,
): Promise<void> {
  const statements = [
    db
      .prepare(
        `UPDATE runs SET status = ?2, summary = ?3, counts = ?4, error_code = ?5, error_message = ?6, finished_at = ?7
         WHERE id = ?1 AND status = 'running'`,
      )
      .bind(
        run.id,
        result.status,
        result.summary,
        JSON.stringify(result.counts),
        result.error?.code ?? null,
        result.error?.message ?? null,
        Date.now(),
      ),
  ];
  if (followUp) {
    // Another follow-up may be waiting, for example when this was a manual run. The same work replaces it. Different
    // work is combined into one normal run, which covers both.
    statements.push(
      db
        .prepare(
          `UPDATE automations SET
             follow_up_at = CASE
               WHEN ?3 IS NULL THEN follow_up_at
               WHEN follow_up_at IS NULL OR follow_up_input IS ?2 THEN ?3
               ELSE MIN(follow_up_at, ?3) END,
             follow_up_input = CASE
               WHEN ?3 IS NULL THEN follow_up_input
               WHEN follow_up_at IS NULL OR follow_up_input IS ?2 THEN ?2 END,
             follow_up_attempts = ?4
           WHERE id = ?1 AND enabled >= ?5`,
        )
        .bind(run.automation_id, run.input, followUp.at, followUp.attempts, wasEnabled ? 1 : 0),
    );
  } else if (result.status === 'success' && run.input === null) {
    // A normal run without open ends has also done what a waiting follow-up was meant for.
    statements.push(
      db
        .prepare(
          `UPDATE automations SET follow_up_at = NULL, follow_up_attempts = 0 WHERE id = ?1 AND follow_up_input IS NULL`,
        )
        .bind(run.automation_id),
    );
  }
  await db.batch(statements);
}
