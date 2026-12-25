/** Creates TickTick tasks through the effect ledger, and finds out what became of unclear attempts. */
import { z } from 'zod';
import {
  buildTask,
  matchesTask,
  transferKey,
  type NerConfig,
  type TransferRecord,
  type UnresolvedTransfer,
} from '../../../shared/automations/notion-expiration-reminder';
import { addDays, isLocalDate, toLocalDate, type LocalDate } from '../../../shared/time';
import { tickTickIntegration } from '../../integrations/ticktick';
import {
  LOOKUP_LIMIT,
  TASK_STATUS,
  UNDONE_RANGE_MS,
  type TickTickClient,
  type TickTickTask,
} from '../../integrations/ticktick/client';
import { dayOf, startOfDay } from '../../integrations/ticktick/dates';
import type { AutomationContext, OpenConnection } from '../../platform/definitions';
import { isReset, type EffectLookup, type EffectRecord, type ExecuteOutcome } from '../../platform/effects';
import { AppError, IntegrationError, logUnexpected } from '../../platform/errors';
import type { TransferCandidate } from './evaluation';

type Context = AutomationContext<NerConfig>;

/** Tolerates clocks that differ from ours when looking for tasks completed after the attempt. */
const CLOCK_MARGIN_MS = 60 * 60_000;

const localDate = z.string().refine(isLocalDate);

/** Stored in the ledger with every attempt, and permanently. Only add optional fields. */
export const transferRequestSchema = z.object({
  /** The TickTick account in which an unclear attempt has to be looked up. */
  connectionId: z.string().min(1),
  credentialsSetAt: z.number().optional(),
  pageId: z.string().min(1),
  expiresOn: localDate,
  title: z.string(),
  url: z.string().min(1),
  createdOn: localDate,
});
export type TransferRequest = z.infer<typeof transferRequestSchema>;

/** Stored in the ledger, and permanently. Only add optional fields. */
export interface TransferResult {
  taskId: string | null;
  projectId: string | null;
  createdOn: LocalDate | null;
  title: string;
  /** The user confirmed that the task exists. */
  manual?: true;
}

const storedResultSchema = z.looseObject({
  createdOn: localDate.optional().catch(undefined),
  taskId: z.string().nullable().catch(null),
});

/** Null after a reset: the entry counts as never transferred. */
export function toTransferRecord(record: EffectRecord<unknown, unknown>): TransferRecord | null {
  if (isReset(record)) return null;
  const at = record.updatedAt;
  switch (record.state) {
    case 'done': {
      const createdOn = storedResultSchema.safeParse(record.result).data?.createdOn;
      return { state: 'transferred', at, ...(createdOn ? { createdOn } : {}) };
    }
    case 'failed':
      return { state: 'failed', at, ...(record.error ? { error: record.error.message } : {}) };
    case 'claimed':
    case 'uncertain':
      return {
        state: record.state === 'claimed' ? 'in_progress' : 'uncertain',
        at,
        ...(record.verifyAfter === null ? {} : { verifyAfter: record.verifyAfter }),
        ...(record.error ? { error: record.error.message } : {}),
      };
  }
}

/** Identifies the entry of a transfer, even if its stored request cannot be read. */
export function describeTransfer(record: EffectRecord): Omit<UnresolvedTransfer, 'transfer'> {
  const request = transferRequestSchema.safeParse(record.request).data;
  const [pageId = '', expiresOn = ''] = record.key.split(':');
  return { pageId, expiresOn, title: request?.title ?? 'Untitled', url: request?.url ?? '' };
}

/** The result of a transfer that the user found in TickTick. */
export function toManualResult(record: EffectRecord): TransferResult {
  const request = transferRequestSchema.safeParse(record.request).data;
  const { title } = describeTransfer(record);
  return { manual: true, taskId: null, projectId: null, createdOn: request?.createdOn ?? null, title };
}

export async function listUnresolvedTransfers(ctx: Context): Promise<UnresolvedTransfer[]> {
  const records = await ctx.effects.listUnresolved();
  return records.flatMap((record) => {
    const transfer = toTransferRecord(record);
    return transfer ? [{ ...describeTransfer(record), transfer }] : [];
  });
}

// --- Creating -------------------------------------------------------------------------------------

export async function transferEntry(
  ctx: Context,
  { client: ticktick, credentialsSetAt }: OpenConnection<TickTickClient>,
  connectionId: string,
  entry: TransferCandidate,
): Promise<{ outcome: ExecuteOutcome<TransferResult>; dueOn: LocalDate }> {
  // Not the day on which the run started: it may have crossed midnight.
  const today = toLocalDate(ctx.now(), ctx.timeZone);
  const task = buildTask(entry, entry.expiresOn, today);
  const request: TransferRequest = {
    connectionId,
    credentialsSetAt,
    pageId: entry.pageId,
    expiresOn: entry.expiresOn,
    title: entry.title,
    url: entry.url,
    createdOn: today,
  };
  const outcome = await ctx.effects.executeOnce<TransferResult>(transferKey(entry.pageId, entry.expiresOn), {
    request,
    perform: async () => {
      const { title, content, dueDate } = task;
      const created = await ticktick.createTask({ title, content, date: dueDate, timeZone: ctx.timeZone });
      return { taskId: created.id, projectId: created.projectId, createdOn: today, title };
    },
  });
  return { outcome, dueOn: task.dueDate };
}

/** Compares the stored task with what was sent. Returns a warning, or null. The task exists, so nothing is repeated. */
export async function checkCreatedTask(
  ctx: Context,
  ticktick: TickTickClient,
  result: TransferResult,
  expected: { dueOn: LocalDate; url: string },
): Promise<string | null> {
  try {
    const task = result.taskId && (await ticktick.getTask(result.projectId ?? 'inbox', result.taskId));
    if (!task) return 'It could not be read back from TickTick.';
    const problems: string[] = [];
    if (dayOf(task.dueDate, ctx.timeZone) !== expected.dueOn) problems.push('TickTick shows another due date');
    if (!textOf(task).includes(expected.url)) problems.push('the Notion link is missing in TickTick');
    return problems.length === 0 ? null : `Please check it: ${problems.join(', and ')}.`;
  } catch (error) {
    logUnexpected('ner.checkCreatedTask', error);
    return 'It could not be read back from TickTick.';
  }
}

// --- Verifying ------------------------------------------------------------------------------------

/**
 * Looks for the task of an unclear attempt in every place where it can be by now: still open, moved to a later day,
 * moved to another list, completed, or marked as "won't do". It only reports a task as absent if all lookups succeeded
 * and none of them was cut off. Reading the inbox is an extra that TickTick may not support. No lookup finds a task that
 * was deleted, or that was moved to another list and also lost its date or got one after the range of `listUndone`.
 *
 * After a reset, the task from before it does not count as the new one.
 *
 * Transfers of the same day share the fetched lists.
 */
export function createTransferLookup(ctx: Context): EffectLookup<unknown, TransferResult> {
  const fetched = new Map<string, Promise<TickTickTask[]>>();
  const fetchOnce = (key: string, fetchTasks: () => Promise<TickTickTask[]>): Promise<TickTickTask[]> => {
    let tasks = fetched.get(key);
    if (!tasks) {
      tasks = fetchTasks();
      fetched.set(key, tasks);
    }
    return tasks;
  };

  return async (record) => {
    const request = transferRequestSchema.safeParse(record.request).data;
    if (!request) {
      throw new AppError('transfer_unverifiable', 'The details of this attempt cannot be read. Check TickTick yourself.');
    }
    const { createdOn, expiresOn, url } = request;
    // An unclear attempt has no result of its own, so this is the task from before a reset.
    const earlier = storedResultSchema.safeParse(record.result).data;
    const { client: ticktick, credentialsSetAt, connectionId } = await openForLookup(ctx, request.connectionId);

    const yesterday = startOfDay(addDays(createdOn, -1), ctx.timeZone);
    const dayAfterTomorrow = startOfDay(addDays(createdOn, 2), ctx.timeZone);
    const sources: { name: string; limited: boolean; optional?: true; fetch: () => Promise<TickTickTask[]> }[] = [
      {
        name: 'undone',
        limited: true,
        fetch: () => ticktick.listUndone({ from: yesterday, to: yesterday + UNDONE_RANGE_MS }),
      },
      {
        name: 'filtered',
        limited: true,
        fetch: () => ticktick.filterTasks({ from: yesterday, to: dayAfterTomorrow }, Object.values(TASK_STATUS)),
      },
      {
        name: 'completed',
        limited: true,
        // Records are verified oldest first, so this range covers the later attempts of the same day as well.
        fetch: () =>
          ticktick.listCompleted({ from: record.claimedAt - CLOCK_MARGIN_MS, to: ctx.now() + CLOCK_MARGIN_MS }),
      },
      { name: 'inbox', limited: false, optional: true, fetch: () => ticktick.listInboxTasks() },
    ];

    let problem: unknown = null;
    for (const source of sources) {
      let tasks: TickTickTask[];
      try {
        tasks = await fetchOnce([connectionId, credentialsSetAt, createdOn, source.name].join(' '), source.fetch);
      } catch (error) {
        const unsupported = error instanceof IntegrationError && error.kind === 'not_found';
        if (!source.optional || !unsupported) problem ??= error;
        continue;
      }
      const match = tasks.find((task) => task.id !== earlier?.taskId && matchesTask(textOf(task), url, expiresOn));
      if (match && earlier?.taskId === null) {
        problem ??= new AppError(
          'lookup_ambiguous',
          'TickTick has a task for this entry, but it can be the one from before the reset. Check TickTick and decide yourself.',
        );
      } else if (match) {
        return { taskId: match.id, projectId: match.projectId, createdOn, title: match.title ?? request.title };
      }
      if (source.limited && tasks.length >= LOOKUP_LIMIT) {
        problem ??= new AppError(
          'lookup_incomplete',
          'TickTick has too many tasks in this period to be sure. Check TickTick and decide yourself.',
        );
      }
    }
    if (problem !== null) throw problem;
    if (connectionId !== request.connectionId || credentialsSetAt !== request.credentialsSetAt) {
      throw new AppError(
        'account_unknown',
        'The TickTick connection of this attempt was removed or its token was replaced. The task is not in the current account, but it may be in another account. Check TickTick and decide yourself.',
      );
    }
    return null;
  };
}

/**
 * The connection that made the attempt, or the selected one if that was removed, for example by a restore. Finding the
 * task there is proof. Not finding it proves nothing, because it can be a different account.
 */
async function openForLookup(
  ctx: Context,
  original: string,
): Promise<OpenConnection<TickTickClient> & { connectionId: string }> {
  try {
    return { ...(await ctx.open(tickTickIntegration, original)), connectionId: original };
  } catch (error) {
    const selected = ctx.config.tickTickConnectionId;
    const removed = error instanceof AppError && error.code === 'connection_missing';
    if (!removed || !selected || selected === original) throw error;
    return { ...(await ctx.open(tickTickIntegration, selected)), connectionId: selected };
  }
}

function textOf(task: TickTickTask): string {
  return `${task.content ?? ''}\n${task.desc ?? ''}`;
}
