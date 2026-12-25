import {
  canTransferNow,
  hasExcludedStatuses,
  MAX_TRANSFERS_PER_RUN,
  nerRunInputSchema,
  normalizePageId,
  type NerConfig,
} from '../../../shared/automations/notion-expiration-reminder';
import { formatDayMonthYear, toLocalTime } from '../../../shared/time';
import { tickTickIntegration } from '../../integrations/ticktick';
import type { RunContext, RunOutcome } from '../../platform/definitions';
import { SETTLE_MS } from '../../platform/effects';
import { AppError, IntegrationError } from '../../platform/errors';
import { followUpForError } from '../../platform/follow-up';
import { MAX_ENTRIES } from './entries';
import {
  evaluateEntries,
  hasExpiration,
  keyOf,
  oldestFirst,
  selectTransfers,
  type Evaluation,
  type TransferCandidate,
} from './evaluation';
import { readinessIssues } from './readiness';
import {
  closeRequests,
  hasRequests,
  isRequested,
  openRequests,
  readRequests,
  saveRequests,
} from './requests';
import { ensureBaseline } from './store';
import { checkCreatedTask, createTransferLookup, describeTransfer, transferEntry } from './transfers';

/** Creating a task and reading it back. */
const REQUESTS_PER_TRANSFER = 2;

type Context = RunContext<NerConfig>;

class Tally {
  created = 0;
  confirmed = 0;
  failed = 0;
  skipped = 0;
  unclear = 0;
  /** Keys of transfers that need no further run. */
  readonly settled = new Set<string>();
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

  await ensureBaseline(ctx);
  const chosen = await readChosen(ctx);

  const tally = new Tally();
  const reported = await settleEarlierTransfers(ctx, tally);
  const plan = await planTransfers(ctx, tally, chosen, reported);
  const stop = await transferAll(ctx, tickTickConnectionId, plan.selected, tally);
  await closeRequests(ctx, tally.settled);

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
    const retry = stop && followUpForError(stop.cause, ctx.now());
    if (retry?.kind === 'verify') {
      return { followUp: { ...retry, notBefore: Math.max(retry.notBefore, tally.verifyAfter) } };
    }
    if (!stop && (plan.untried > 0 || (plan.remaining > 0 && tally.created > 0))) {
      return { followUp: { kind: 'continue' } };
    }
    if (tally.unclear > 0) return { followUp: { kind: 'verify', notBefore: tally.verifyAfter } };
    return {};
  }
}

/** The entries that this run is limited to, or null for a normal run. */
async function readChosen(ctx: Context): Promise<string[] | null> {
  if (ctx.run.input === null || ctx.run.input === undefined) return null;
  const chosen = [...new Set(nerRunInputSchema.parse(ctx.run.input).pageIds.map(normalizePageId))];
  if (ctx.run.trigger === 'manual') {
    // Before anything can fail, so that a later run knows that the user asked for them.
    const { keys, pages } = await readRequests(ctx);
    await saveRequests(ctx, { keys, pages: new Set([...pages, ...chosen]) });
  }
  return chosen;
}

/**
 * Finds out what became of transfers with an unclear outcome, and returns the pages that the run history explains by
 * that. Those that turn out to be missing are not among them: they are evaluated again like any other entry, because
 * the entry may have changed since.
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

/** `chosen` is null for a normal run, which handles everything that is due or requested. */
async function planTransfers(
  ctx: Context,
  tally: Tally,
  chosen: string[] | null,
  reported: Set<string>,
): Promise<Plan> {
  const requests = await readRequests(ctx);
  const isWanted = (entry: TransferCandidate) => isRequested(requests, entry);
  if (!chosen && !hasRequests(requests)) {
    return toPlan(await evaluateEntries(ctx, ctx.config, { all: false }), isWanted);
  }

  // Requested entries may expire at any time, so all entries are read.
  const transfers = chosen?.length ?? Math.min(requests.keys.size + requests.pages.size, MAX_TRANSFERS_PER_RUN);
  const evaluation = await evaluateEntries(ctx, ctx.config, {
    all: true,
    reservedRequests: transfers * REQUESTS_PER_TRANSFER,
  });
  const open = openRequests(requests, evaluation);
  if (!chosen) {
    await saveRequests(ctx, open);
    return toPlan(evaluation, isWanted);
  }
  const selected = await selectChosen(ctx, evaluation, { chosen, isWanted }, tally, reported);
  await saveRequests(ctx, { ...open, keys: new Set([...open.keys, ...selected.map(keyOf)]) });
  // A cut-off list only matters if an entry could not be found, which is reported on the entry.
  return { selected: selected.toSorted(oldestFirst), remaining: 0, untried: 0, truncated: false };
}

function toPlan(evaluation: Evaluation, isWanted: (entry: TransferCandidate) => boolean): Plan {
  const { selected, remaining } = selectTransfers(evaluation, isWanted);
  return {
    selected,
    remaining: remaining.length,
    untried: remaining.filter((entry) => entry.status !== 'failed').length,
    truncated: evaluation.truncated,
  };
}

/**
 * Retries and follow-ups get page ids too, but if an expiration date has changed since the user chose the entry, that is
 * another transfer, which waits for its own date.
 */
async function selectChosen(
  ctx: Context,
  { entries, truncated }: Evaluation,
  { chosen, isWanted }: { chosen: string[]; isWanted: (entry: TransferCandidate) => boolean },
  tally: Tally,
  reported: Set<string>,
): Promise<TransferCandidate[]> {
  const byId = new Map(entries.map((entry) => [entry.pageId, entry]));
  const missing = truncated
    ? 'It is not among the entries that could be read.'
    : hasExcludedStatuses(ctx.config)
      ? 'Its status is excluded, or it is no longer in the Notion database.'
      : 'It is no longer in the Notion database.';
  const selected: TransferCandidate[] = [];
  for (const pageId of chosen) {
    const entry = byId.get(pageId);
    if (
      entry &&
      hasExpiration(entry) &&
      canTransferNow(entry) &&
      (isWanted(entry) || entry.status === 'due' || entry.transfer?.state === 'failed')
    ) {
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
      message: entry?.reason ?? missing,
      ...(entry ? { url: entry.url } : {}),
    });
  }
  return selected;
}

type Stop =
  | { kind: 'budget'; untouched: number; error?: undefined }
  | { kind: 'rejected'; untouched: number; error: { code: string; message: string }; cause: unknown };

/** Returns why it stopped early, or null when every entry was handled. */
async function transferAll(
  ctx: Context,
  connectionId: string,
  entries: TransferCandidate[],
  tally: Tally,
): Promise<Stop | null> {
  if (entries.length === 0) return null;
  const connection = await ctx.open(tickTickIntegration, connectionId);

  for (const [index, entry] of entries.entries()) {
    const untouched = entries.length - index;
    if (ctx.budget.remaining < REQUESTS_PER_TRANSFER) return { kind: 'budget', untouched };

    const { outcome, dueOn } = await transferEntry(ctx, connection, connectionId, entry);
    const item = { key: entry.pageId, title: entry.title, url: entry.url };
    const expiry = `Expires ${formatDayMonthYear(entry.expiresOn)}.`;
    switch (outcome.status) {
      case 'done': {
        tally.settled.add(keyOf(entry));
        if (outcome.replayed) break;
        tally.created++;
        const warning = await checkCreatedTask(ctx, connection.client, outcome.result, { dueOn, url: entry.url });
        const message = `${expiry} Task created, due ${formatDayMonthYear(dueOn)}.`;
        await ctx.recordItem({ ...item, status: 'success', message: warning ? `${message} ${warning}` : message });
        break;
      }
      case 'failed': {
        const kind = outcome.cause instanceof IntegrationError ? outcome.cause.kind : null;
        if (kind === 'budget') return { kind: 'budget', untouched };
        // It would fail for every other entry as well. They stay as they are and are due in the next run.
        if (kind === 'auth' || kind === 'permission' || kind === 'rate_limited') {
          return { kind: 'rejected', untouched, error: outcome.error, cause: outcome.cause };
        }
        tally.settled.add(keyOf(entry));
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
