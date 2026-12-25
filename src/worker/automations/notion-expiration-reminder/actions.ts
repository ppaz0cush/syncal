import {
  buildTask,
  nerActionInputs,
  transferKey,
  type NerConfig,
  type NerDataSource,
  type NerEntryList,
  type NerPreview,
  type NerProperty,
  type ReminderOverride,
  type TransferRecord,
} from '../../../shared/automations/notion-expiration-reminder';
import type { LocalDate } from '../../../shared/time';
import { notionIntegration } from '../../integrations/notion';
import { defineAction, type AutomationAction, type AutomationContext } from '../../platform/definitions';
import type { EffectRecord } from '../../platform/effects';
import { AppError } from '../../platform/errors';
import { describeProperty } from './entries';
import { evaluateEntries, selectTransfers, type Evaluation } from './evaluation';
import { closeRequests, isRequested, readRequests } from './requests';
import { saveOverride } from './store';
import { listUnresolvedTransfers, toManualResult, toTransferRecord } from './transfers';

type Context = AutomationContext<NerConfig>;

export const actions: Record<keyof typeof nerActionInputs, AutomationAction<NerConfig>> = {
  listDataSources: defineAction(nerActionInputs.listDataSources, async (ctx: Context, { connectionId }) => {
    const notion = await ctx.connect(notionIntegration, connectionId);
    return { dataSources: (await notion.searchDataSources()) satisfies NerDataSource[] };
  }),

  describeDataSource: defineAction(
    nerActionInputs.describeDataSource,
    async (
      ctx: Context,
      { connectionId, dataSourceId },
    ): Promise<{ dataSource: NerDataSource; properties: NerProperty[] }> => {
      const notion = await ctx.connect(notionIntegration, connectionId);
      const { id, name, url, properties } = await notion.getDataSource(dataSourceId);
      return { dataSource: { id, name, url }, properties: properties.map(describeProperty) };
    },
  ),

  listEntries: defineAction(
    nerActionInputs.listEntries,
    async (ctx: Context, { config = ctx.config, includeExcluded }) =>
      toEntryList(ctx, await evaluateEntries(ctx, config, { all: true, includeExcluded })),
  ),

  preview: defineAction(
    nerActionInputs.preview,
    async (ctx: Context, { config = ctx.config }): Promise<NerPreview> => {
      const evaluation = await evaluateEntries(ctx, config, { all: true });
      const requests = await readRequests(ctx);
      const tasks = selectTransfers(evaluation, (entry) => isRequested(requests, entry)).selected.map((entry) => ({
        pageId: entry.pageId,
        task: buildTask(entry, entry.expiresOn, evaluation.today),
      }));
      return { ...(await toEntryList(ctx, evaluation)), tasks };
    },
  ),

  setOverride: defineAction(
    nerActionInputs.setOverride,
    async (ctx: Context, { pageId, override }): Promise<{ override: ReminderOverride }> => {
      await saveOverride(ctx, pageId, override);
      return { override };
    },
  ),

  resolveTransfer: defineAction(nerActionInputs.resolveTransfer, async (ctx: Context, input) => ({
    transfer: await resolveTransfer(ctx, input.pageId, input.expiresOn, input.resolution),
  })),

  resetTransfer: defineAction(nerActionInputs.resetTransfer, async (ctx: Context, { pageId, expiresOn }) => ({
    transfer: await resetTransfer(ctx, pageId, expiresOn),
  })),
};

async function toEntryList(ctx: Context, evaluation: Evaluation): Promise<NerEntryList> {
  const { today, baseline, entries, truncated } = evaluation;
  return { today, baseline, fetchedAt: ctx.now(), entries, truncated, unresolved: await listUnresolvedTransfers(ctx) };
}

async function resolveTransfer(
  ctx: Context,
  pageId: string,
  expiresOn: LocalDate,
  resolution: 'transferred' | 'retry',
): Promise<TransferRecord | null> {
  const key = transferKey(pageId, expiresOn);
  const record = await getTransfer(ctx, key);

  const settled = record.state === 'done' ? 'transferred' : record.state === 'failed' ? 'retry' : null;
  if (settled === resolution) return toTransferRecord(record);
  if (settled === 'transferred') {
    throw new AppError('already_transferred', 'The task has been found in the meantime, so nothing is repeated.', 409);
  }
  if (record.verifyAfter !== null && ctx.now() < record.verifyAfter) {
    throw new AppError(
      'verification_pending',
      'TickTick may still be working on this request. Please try again in a few minutes.',
      409,
      { verifyAfter: record.verifyAfter },
    );
  }

  if (resolution === 'transferred') {
    await ctx.effects.markDone(key, toManualResult(record));
  } else {
    await ctx.effects.markAbsent(key);
  }
  const updated = await ctx.effects.get(key);
  return toTransferRecord(updated ?? record);
}

async function resetTransfer(ctx: Context, pageId: string, expiresOn: LocalDate): Promise<TransferRecord | null> {
  const key = transferKey(pageId, expiresOn);
  const { state } = await getTransfer(ctx, key);
  if (state === 'claimed' || state === 'uncertain') {
    throw new AppError('transfer_unresolved', 'This transfer is not finished yet, so it cannot be reset.', 409);
  }
  if (state === 'done') {
    // An old "Transfer now" would otherwise make the next run create the task before its transfer date.
    await closeRequests(ctx, new Set([key]));
    await ctx.effects.reset(key);
  }
  return toTransferRecord(await getTransfer(ctx, key));
}

async function getTransfer(ctx: Context, key: string): Promise<EffectRecord> {
  const record = await ctx.effects.get(key);
  if (!record) throw new AppError('not_found', 'This transfer does not exist.', 404);
  return record;
}
