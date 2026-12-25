import { z } from 'zod';
import {
  canTransferNow,
  nerRunInputSchema,
  normalizePageId,
  transferKey,
  type NerConfig,
} from '../../../shared/automations/notion-expiration-reminder';
import { formatDayMonthYear, toLocalTime } from '../../../shared/time';
import { tickTickIntegration } from '../../integrations/ticktick';
import type { RunContext, RunOutcome } from '../../platform/definitions';
import { SETTLE_MS } from '../../platform/effects';
import { AppError, IntegrationError } from '../../platform/errors';
import { MAX_ENTRIES } from './entries';
import {
  evaluateEntries,
  hasExpiration,
  oldestFirst,
  selectTransfers,
  type Evaluation,
  type TransferCandidate,
} from './evaluation';
import { readinessIssues } from './readiness';
import { ensureBaseline } from './store';
import { checkCreatedTask, createTransferLookup, describeTransfer, transferEntry } from './transfers';

/** Creating a task and reading it back. */
const REQUESTS_PER_TRANSFER = 2;

const requestedSchema = z.array(z.string()).nullable().catch(null);

type Context = RunContext<NerConfig>;

class Tally {
  created = 0;
  confirmed = 0;
  failed = 0;
  skipped = 0;
  unclear = 0;
  /** Earliest time at which every unclear transfer can be looked up. */
  verifyAfter = 0;

  markUnclear(verifyAfter: number): void {
    this.unclear++;
    this.verifyAfter = Math.max(this.verifyAfter, verifyAfter);
  }

  toString(): string {
    const tasks = (count: number) => `${count} ${count === 1 ? 'task' : 'tasks'}`;
    const parts = [
      this.created && `${tasks(this.created)} created`,
      this.confirmed && `${tasks(this.confirmed)} from an earlier run confirmed`,
      this.failed && `${this.failed} failed`,
      this.unclear && `${this.unclear} unclear`,
      this.skipped && `${this.skipped} skipped`,
    ].filter(Boolean);
    return parts.join(', ') || 'Nothing to transfer';
  }
}

export async function runReminder(ctx: Context): Promise<RunOutcome> {
  const issues = readinessIssues(ctx.config);
  const tickTickConnectionId = ctx.config.tickTickConnectionId;
  if (issues.length > 0 || !tickTickConnectionId) {
    throw new AppError('not_ready', 'The configuration is incomplete.', 409, issues);
  }

  const tally = new Tally();
  const reported = await settleEarlierTransfers(ctx, tally);

  await ensureBaseline(ctx);
  const plan = await planTransfers(ctx, tally, reported);
  const stop = await transferAll(ctx, tickTickConnectionId, plan.selected, tally);

  const notes: string[] = [];
  if (stop?.error) notes.push(`Stopped: ${stop.error.message}`);
  const left = plan.remaining + (stop?.untouched ?? 0);
  if (left > 0) notes.push(`${left} still to be transferred.`);
  if (plan.truncated) {
    notes.push(`Not every entry was checked, because the database has more than ${MAX_ENTRIES} entries to look at.`);
  }

  return {
    summary: notes.length === 0 ? `${tally}` : `${tally}. ${notes.join(' ')}`,
    ...(stop?.error
      ? { status: tally.created + tally.confirmed > 0 ? 'partial' : 'failed', error: stop.error }
      : {}),
    ...followUp(),
  };

  function followUp(): Pick<RunOutcome, 'followUp'> {
    // Only after progress, so that a limit that is hit every time cannot cause endless runs.
    if (stop?.kind === 'budget') {
      return tally.created + tally.confirmed > 0
        ? { followUp: { kind: 'continue' } }
        : { followUp: { kind: 'verify', notBefore: Math.max(tally.verifyAfter, ctx.now() + SETTLE_MS) } };
    }
    if (!stop && (plan.untried > 0 || (plan.remaining > 0 && tally.created > 0))) {
      return { followUp: { kind: 'continue' } };
    }
    if (tally.unclear > 0) return { followUp: { kind: 'verify', notBefore: tally.verifyAfter } };
    return {};
  }
}

/**
 * Finds out what became of transfers with an unclear outcome. Those that turn out to be missing are not reported here:
 * they are evaluated again like any other entry, because the entry may have changed since.
 */
async function settleEarlierTransfers(ctx: Context, tally: Tally): Promise<Set<string>> {
  const reported = new Set<string>();
  for (const { record, outcome } of await ctx.effects.verifyUnresolved(createTransferLookup(ctx))) {
    if (outcome.status === 'absent') continue;
    const { pageId, expiresOn, title, url } = describeTransfer(record);
    const item = { key: pageId, title, ...(url ? { url } : {}) };
    const expiry = `Expires ${formatDayMonthYear(expiresOn)}.`;
    reported.add(pageId);
    if (outcome.status === 'done') {
      tally.confirmed++;
      const message = `${expiry} An earlier attempt was unclear, but the task exists in TickTick.`;
      await ctx.recordItem({ ...item, status: 'success', message });
      continue;
    }
    // After a failed lookup there is nothing to wait for but better conditions.
    tally.markUnclear(outcome.status === 'waiting' ? outcome.verifyAfter : ctx.now() + SETTLE_MS);
    const reason =
      outcome.status === 'waiting'
        ? `It is checked after ${toLocalTime(outcome.verifyAfter, ctx.timeZone)}.`
        : `The check failed: ${outcome.error.message}`;
    const message = `${expiry} TickTick may or may not have created this task, so it is not created again. ${reason}`;
    await ctx.recordItem({ ...item, status: 'failed', message });
  }
  return reported;
}

interface Plan {
  selected: TransferCandidate[];
  /** Ready to be transferred, but beyond the limit of one run. */
  remaining: number;
  /** Those of the remaining entries that no run has tried yet. */
  untried: number;
  truncated: boolean;
}

async function planTransfers(ctx: Context, tally: Tally, reported: Set<string>): Promise<Plan> {
  if (ctx.run.input === null || ctx.run.input === undefined) {
    const evaluation = await evaluateEntries(ctx, ctx.config, { all: false });
    const { selected, remaining } = selectTransfers(evaluation);
    return {
      selected,
      remaining: remaining.length,
      untried: remaining.filter((entry) => entry.status === 'due').length,
      truncated: evaluation.truncated,
    };
  }

  const pageIds = [...new Set(nerRunInputSchema.parse(ctx.run.input).pageIds.map(normalizePageId))];
  const requested = await readRequested(ctx);
  // The chosen entries may expire at any time, so all entries are read.
  const evaluation = await evaluateEntries(ctx, ctx.config, {
    all: true,
    reservedRequests: pageIds.length * REQUESTS_PER_TRANSFER,
  });
  const selected = await selectRequested(ctx, evaluation, { pageIds, requested }, tally, reported);
  if (requested === null) await ctx.setState({ requested: selected.map(keyOf) });
  // A cut-off list only matters if an entry could not be found, which is reported on the entry.
  return { selected: selected.toSorted(oldestFirst), remaining: 0, untried: 0, truncated: false };
}

/**
 * The transfers that the user asked for, or null for the current ones of all given pages. Retries and follow-ups get
 * page ids too, but if an expiration date has changed since, that is another transfer, which waits for its own date.
 */
async function readRequested(ctx: Context): Promise<string[] | null> {
  if (ctx.run.trigger === 'follow_up') return requestedSchema.parse((await ctx.getState()).requested);
  const requested = ctx.run.trigger === 'retry' ? [] : null;
  await ctx.setState({ requested });
  return requested;
}

async function selectRequested(
  ctx: Context,
  { entries, truncated }: Evaluation,
  { pageIds, requested }: { pageIds: string[]; requested: string[] | null },
  tally: Tally,
  reported: Set<string>,
): Promise<TransferCandidate[]> {
  const isWanted = (entry: TransferCandidate) =>
    requested === null ||
    requested.includes(keyOf(entry)) ||
    entry.status === 'due' ||
    entry.transfer?.state === 'failed';

  const byId = new Map(entries.map((entry) => [entry.pageId, entry]));
  const selected: TransferCandidate[] = [];
  for (const pageId of pageIds) {
    const entry = byId.get(pageId);
    if (entry && hasExpiration(entry) && canTransferNow(entry) && isWanted(entry)) {
      selected.push(entry);
      continue;
    }
    // Either explained above already, or finished by the run that this one continues.
    if (reported.has(pageId) || (ctx.run.trigger === 'follow_up' && entry?.status === 'transferred')) continue;
    tally.skipped++;
    await ctx.recordItem({
      key: pageId,
      title: entry?.title ?? 'Unknown entry',
      status: 'skipped',
      message:
        entry?.reason ??
        (truncated ? 'It is not among the entries that could be read.' : 'It is no longer in the Notion database.'),
      ...(entry ? { url: entry.url } : {}),
    });
  }
  return selected;
}

function keyOf(entry: TransferCandidate): string {
  return transferKey(entry.pageId, entry.expiresOn);
}

type Stop =
  | { kind: 'budget'; untouched: number; error?: undefined }
  | { kind: 'rejected'; untouched: number; error: { code: string; message: string } };

/** Returns why it stopped early, or null when every entry was handled. */
async function transferAll(
  ctx: Context,
  connectionId: string,
  entries: TransferCandidate[],
  tally: Tally,
): Promise<Stop | null> {
  if (entries.length === 0) return null;
  const ticktick = await ctx.connect(tickTickIntegration, connectionId);

  for (const [index, entry] of entries.entries()) {
    const untouched = entries.length - index;
    if (ctx.budget.remaining < REQUESTS_PER_TRANSFER) return { kind: 'budget', untouched };

    const { outcome, dueOn } = await transferEntry(ctx, ticktick, connectionId, entry);
    const item = { key: entry.pageId, title: entry.title, url: entry.url };
    const expiry = `Expires ${formatDayMonthYear(entry.expiresOn)}.`;
    switch (outcome.status) {
      case 'done': {
        if (outcome.replayed) break;
        tally.created++;
        const warning = await checkCreatedTask(ctx, ticktick, outcome.result, { dueOn, url: entry.url });
        const message = `${expiry} Task created, due ${formatDayMonthYear(dueOn)}.`;
        await ctx.recordItem({ ...item, status: 'success', message: warning ? `${message} ${warning}` : message });
        break;
      }
      case 'failed': {
        const kind = outcome.cause instanceof IntegrationError ? outcome.cause.kind : null;
        if (kind === 'budget') return { kind: 'budget', untouched };
        // It would fail for every other entry as well. They stay as they are and are due in the next run.
        if (kind === 'auth' || kind === 'permission') return { kind: 'rejected', untouched, error: outcome.error };
        tally.failed++;
        await ctx.recordItem({ ...item, status: 'failed', message: `${expiry} ${outcome.error.message}` });
        break;
      }
      case 'uncertain':
      case 'unresolved': {
        tally.markUnclear(outcome.verifyAfter);
        const problem = outcome.status === 'uncertain' ? `${outcome.error.message} ` : '';
        const time = toLocalTime(outcome.verifyAfter, ctx.timeZone);
        const message = `${expiry} ${problem}The task may exist, so this is checked after ${time} before anything is repeated.`;
        await ctx.recordItem({ ...item, status: 'failed', message });
      }
    }
  }
  return null;
}

/** Retrying normally repeats the failed entries only. Undefined starts a normal run, which handles everything due. */
export function retryInput(_original: unknown, failedKeys: string[]): unknown {
  const pageIds = [...new Set(failedKeys)];
  return nerRunInputSchema.safeParse({ pageIds }).data;
}
