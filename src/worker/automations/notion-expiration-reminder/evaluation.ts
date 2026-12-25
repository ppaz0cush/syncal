/** Turns Notion entries into decisions. The table, the preview and the run all go through this file. */
import {
  canTransferNow,
  evaluateEntry,
  isTransferable,
  MAX_TRANSFERS_PER_RUN,
  transferKey,
  type EvaluatedEntry,
  type NerConfig,
} from '../../../shared/automations/notion-expiration-reminder';
import { addDays, toLocalDate, type LocalDate } from '../../../shared/time';
import { notionIntegration } from '../../integrations/notion';
import type { AutomationContext } from '../../platform/definitions';
import { AppError } from '../../platform/errors';
import { loadAllEntries, loadEntriesUntil, openSource } from './entries';
import { readingIssues } from './readiness';
import { readOverrides, resolveBaseline } from './store';
import { toTransferRecord, type TransferRequest, type TransferResult } from './transfers';

export interface Evaluation {
  today: LocalDate;
  baseline: LocalDate;
  entries: EvaluatedEntry[];
  truncated: boolean;
}

/**
 * Reads and evaluates entries without any side effect. A run only needs those that can be due. Entries with an excluded
 * status are not even read unless they are asked for, but there is no guarantee that they are missing.
 */
export async function evaluateEntries(
  ctx: AutomationContext<NerConfig>,
  config: NerConfig,
  scope: { all: false } | { all: true; includeExcluded?: boolean; reservedRequests?: number },
): Promise<Evaluation> {
  const issues = readingIssues(config);
  if (issues.length > 0 || !config.notionConnectionId) {
    throw new AppError('not_ready', 'The configuration is incomplete.', 409, issues);
  }
  const { timeZone } = ctx;
  const overrides = await readOverrides(ctx);
  const baseline = await resolveBaseline(ctx, config);

  const notion = await ctx.connect(notionIntegration, config.notionConnectionId);
  const includeExcluded = scope.all && scope.includeExcluded;
  const source = await openSource(notion, includeExcluded ? { ...config, excludedStatuses: [] } : config);
  const leads = [...overrides.values()].map((override) => (override.mode === 'days' ? override.days : 0));
  const longestLead = leads.reduce((longest, lead) => Math.max(longest, lead), config.defaultLeadDays);
  // Reading can take a while. The spare day also covers a run that crosses midnight.
  const until = addDays(toLocalDate(ctx.now(), timeZone), longestLead + 1);
  const loaded = scope.all
    ? await loadAllEntries(notion, source, until, timeZone, ctx.budget, scope.reservedRequests)
    : await loadEntriesUntil(notion, source, until, timeZone);

  const keys = loaded.entries.flatMap((entry) =>
    entry.expiresOn === null ? [] : [transferKey(entry.pageId, entry.expiresOn)],
  );
  const records = await ctx.effects.getMany<TransferRequest, TransferResult>(keys);

  const now = ctx.now();
  const today = toLocalDate(now, timeZone);
  const entries = loaded.entries.map((entry) => {
    const record = entry.expiresOn === null ? undefined : records.get(transferKey(entry.pageId, entry.expiresOn));
    return evaluateEntry(
      entry,
      overrides.get(entry.pageId) ?? { mode: 'default' },
      record ? toTransferRecord(record) : null,
      { today, now, baseline, config },
    );
  });
  return { today, baseline, entries, truncated: loaded.truncated };
}

/** An entry that is ready to be transferred, so its expiration date is known. */
export type TransferCandidate = EvaluatedEntry & { expiresOn: LocalDate };

export function hasExpiration(entry: EvaluatedEntry): entry is TransferCandidate {
  return entry.expiresOn !== null;
}

/**
 * The tasks a run without input creates, in creation order: oldest expiration first. If there are more than fit into
 * one run, entries that have not been tried yet go before failed ones. Otherwise, entries that fail every time could
 * keep all others from ever being transferred.
 */
export function selectTransfers(
  { entries, today }: Pick<Evaluation, 'entries' | 'today'>,
  /** Whether the user asked for this entry, whatever its transfer date is. */
  isRequested: (entry: TransferCandidate) => boolean,
): { selected: TransferCandidate[]; remaining: TransferCandidate[] } {
  const candidates = entries
    .filter(hasExpiration)
    .filter((entry) => isTransferable(entry, today) || (isRequested(entry) && canTransferNow(entry)));
  const byPriority = candidates.toSorted(
    (a, b) => Number(a.status === 'failed') - Number(b.status === 'failed') || oldestFirst(a, b),
  );
  return {
    selected: byPriority.slice(0, MAX_TRANSFERS_PER_RUN).toSorted(oldestFirst),
    remaining: byPriority.slice(MAX_TRANSFERS_PER_RUN),
  };
}

export function keyOf(entry: TransferCandidate): string {
  return transferKey(entry.pageId, entry.expiresOn);
}

export function oldestFirst(a: TransferCandidate, b: TransferCandidate): number {
  return a.expiresOn < b.expiresOn ? -1 : a.expiresOn > b.expiresOn ? 1 : a.pageId < b.pageId ? -1 : 1;
}
