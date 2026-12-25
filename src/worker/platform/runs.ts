/** Run history: reading and cleaning up. See run-queue.ts for the life of a run. */
import type { z } from 'zod';
import type {
  RunCounts,
  RunDetail,
  RunInfo,
  RunItem,
  RunItemStatus,
  RunPage,
  runQuerySchema,
  RunStatus,
  RunTrigger,
} from '../../shared/api';
import { AppError } from './errors';
import { invalidInput, parseJson } from './validation';

export interface RunRow {
  id: string;
  automation_id: string;
  trigger: RunTrigger;
  status: RunStatus;
  input: string | null;
  retry_of: string | null;
  summary: string | null;
  counts: string | null;
  error_code: string | null;
  error_message: string | null;
  queued_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export const RUN_COLUMNS = `id, automation_id, trigger, status, input, retry_of, summary, counts, error_code,
  error_message, queued_at, started_at, finished_at`;

const isRetryable = (status: RunStatus) => status === 'failed' || status === 'partial';

export function toRunInfo(row: RunRow): RunInfo {
  return {
    id: row.id,
    automationId: row.automation_id,
    trigger: row.trigger,
    status: row.status,
    summary: row.summary,
    counts: row.counts === null ? null : ((parseJson(row.counts) as RunCounts | undefined) ?? null),
    error: row.error_code === null ? null : { code: row.error_code, message: row.error_message ?? '' },
    retryOf: row.retry_of,
    retryable: isRetryable(row.status),
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/** Newest first. The cursor names the last run of the page, so new runs never shift the following pages. */
export async function listRuns(db: D1Database, query: z.infer<typeof runQuerySchema>): Promise<RunPage> {
  const conditions: string[] = [];
  const values: (string | number)[] = [];
  const where = (condition: string, ...bound: (string | number)[]) => {
    conditions.push(condition);
    values.push(...bound);
  };
  if (query.automationId !== undefined) where('automation_id = ?', query.automationId);
  if (query.status !== undefined) where('status = ?', query.status);
  if (query.from !== undefined) where('queued_at >= ?', query.from);
  if (query.to !== undefined) where('queued_at < ?', query.to);
  if (query.cursor !== undefined) {
    const cursor = /^(\d{1,15})\.(.+)$/.exec(query.cursor);
    if (!cursor) throw invalidInput([{ path: 'cursor', message: 'Invalid cursor' }]);
    where('(queued_at, id) < (?, ?)', Number(cursor[1]), cursor[2]!);
  }

  const { results } = await db
    .prepare(
      `SELECT ${RUN_COLUMNS} FROM runs ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY queued_at DESC, id DESC LIMIT ?`,
    )
    .bind(...values, query.limit + 1)
    .all<RunRow>();
  const page = results.slice(0, query.limit);
  const last = page.at(-1);
  return {
    runs: page.map(toRunInfo),
    nextCursor: results.length > query.limit && last ? `${last.queued_at}.${last.id}` : null,
  };
}

/** The latest run of each automation, whatever its status. */
export async function latestRuns(db: D1Database, automationIds: string[]): Promise<Map<string, RunInfo>> {
  if (automationIds.length === 0) return new Map();
  const latest = db.prepare(
    `SELECT ${RUN_COLUMNS} FROM runs WHERE automation_id = ?1 ORDER BY queued_at DESC, id DESC LIMIT 1`,
  );
  const results = await db.batch<RunRow>(automationIds.map((id) => latest.bind(id)));
  return new Map(results.flatMap(({ results: [row] }) => (row ? [[row.automation_id, toRunInfo(row)]] : [])));
}

async function requireRun(db: D1Database, id: string): Promise<RunRow> {
  const row = await db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?1`).bind(id).first<RunRow>();
  if (!row) throw new AppError('not_found', 'This run does not exist.', 404);
  return row;
}

export async function getRun(db: D1Database, id: string): Promise<RunDetail> {
  const row = await requireRun(db, id);
  const { results } = await db
    .prepare('SELECT key, title, status, message, url FROM run_items WHERE run_id = ?1 ORDER BY seq')
    .bind(id)
    .all<RunItem>();
  return { run: toRunInfo(row), items: results };
}

/** A run that can be retried, together with the keys of its failed items. */
export async function requireRetryable(db: D1Database, id: string): Promise<{ row: RunRow; failedKeys: string[] }> {
  const row = await requireRun(db, id);
  if (!isRetryable(row.status)) {
    throw new AppError('not_retryable', 'Only failed or partly failed runs can be retried.', 409);
  }
  const { results } = await db
    .prepare(`SELECT key FROM run_items WHERE run_id = ?1 AND status = 'failed' ORDER BY seq`)
    .bind(id)
    .all<{ key: string }>();
  return { row, failedKeys: results.map(({ key }) => key) };
}

export async function countItems(db: D1Database, runId: string): Promise<RunCounts> {
  const { results } = await db
    .prepare('SELECT status, COUNT(*) AS total FROM run_items WHERE run_id = ?1 GROUP BY status')
    .bind(runId)
    .all<{ status: RunItemStatus; total: number }>();
  const total = (status: RunItemStatus) => results.find((row) => row.status === status)?.total ?? 0;
  return { succeeded: total('success'), failed: total('failed'), skipped: total('skipped') };
}

const PRUNE_BATCH = 200;

/**
 * Removes a limited number of old runs; the next call continues. Unfinished runs and the latest finished run of each
 * automation stay. Items are removed by the foreign key. The effect ledger is never touched.
 */
export async function pruneRuns(db: D1Database, retentionDays: number): Promise<void> {
  await db
    .prepare(
      `DELETE FROM runs WHERE id IN (
         SELECT old.id FROM runs AS old
         WHERE old.queued_at < ?1 AND old.status NOT IN ('queued', 'running')
           AND EXISTS (
             SELECT 1 FROM runs AS newer
             WHERE newer.automation_id = old.automation_id AND newer.status NOT IN ('queued', 'running')
               AND (newer.queued_at, newer.id) > (old.queued_at, old.id))
         ORDER BY old.queued_at LIMIT ?2)`,
    )
    .bind(Date.now() - retentionDays * 86_400_000, PRUNE_BATCH)
    .run();
}
