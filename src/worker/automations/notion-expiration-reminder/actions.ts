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
import { AppError } from '../../platform/errors';
import { describeProperty } from './entries';
import { evaluateEntries, selectTransfers, type Evaluation } from './evaluation';
import { isRequested, readRequests } from './requests';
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

  listEntries: defineAction(nerActionInputs.listEntries, async (ctx: Context, { config = ctx.config }) =>
    toEntryList(ctx, await evaluateEntries(ctx, config, { all: true })),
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
): Promise<TransferRecord> {
  const key = transferKey(pageId, expiresOn);
  const record = await ctx.effects.get(key);
  if (!record) throw new AppError('not_found', 'This transfer does not exist.', 404);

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
