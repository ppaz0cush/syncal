/**
 * Notion Expiration Reminder: configuration, planner and action contracts.
 *
 * The planner is pure and shared: the scheduled run, the preview and the configuration table all call
 * `evaluateEntry`, so what the user sees is always what a run would do.
 */
import { z } from 'zod';
import { addDays, daysBetween, formatDayMonthYear, isLocalDate, type LocalDate } from '../time';

export const NER_TYPE = 'notion-expiration-reminder';
export const NER_CONFIG_VERSION = 1;
export const MAX_LEAD_DAYS = 3650;

const leadDays = z.int().min(0).max(MAX_LEAD_DAYS);
const localDate = z.string().refine(isLocalDate, 'Use a valid date');
const propertyRef = z.object({ id: z.string().min(1).max(200), name: z.string().max(500) });

export const nerConfigSchema = z.object({
  notionConnectionId: z.string().max(100).nullable(),
  tickTickConnectionId: z.string().max(100).nullable(),
  /** Notion data source (the table inside a database). `name` is only a display cache. */
  dataSource: z.object({ id: z.string().min(1).max(100), name: z.string().max(500) }).nullable(),
  /** The title property is detected automatically: every Notion data source has exactly one. */
  expirationProperty: propertyRef.nullable(),
  statusProperty: propertyRef.nullable(),
  /** Option names, matched case-insensitively. */
  excludedStatuses: z.array(z.string().min(1).max(200)).max(100),
  defaultLeadDays: leadDays,
  /**
   * Entries that expired before this date are skipped. Null uses the date on which the automation was first used with
   * the current data source and expiration property.
   */
  ignoreExpiredBefore: localDate.nullable(),
});
export type NerConfig = z.infer<typeof nerConfigSchema>;

export const NER_DEFAULT_CONFIG: NerConfig = {
  notionConnectionId: null,
  tickTickConnectionId: null,
  dataSource: null,
  expirationProperty: null,
  statusProperty: null,
  excludedStatuses: [],
  defaultLeadDays: 1,
  ignoreExpiredBefore: null,
};

/** Suggested as excluded when a status property is first selected. */
export const SUGGESTED_EXCLUDED_STATUSES = [
  'done',
  'complete',
  'completed',
  'cancelled',
  'canceled',
  'archived',
  'hoàn thành',
  'đã hủy',
  'đã huỷ',
];

export const overrideSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('default') }),
  z.object({ mode: z.literal('days'), days: leadDays }),
  z.object({ mode: z.literal('disabled') }),
]);
export type ReminderOverride = z.infer<typeof overrideSchema>;

/** A Notion page reduced to what this automation needs. */
export interface NerEntry {
  pageId: string;
  title: string;
  url: string;
  /** For a date range, its end. */
  expiresOn: LocalDate | null;
  /** Set when expiresOn is null. */
  expirationIssue: 'missing' | 'invalid' | null;
  statuses: string[];
}

/** What the effect ledger knows about one entry and expiration cycle. */
export interface TransferRecord {
  /** in_progress: a run is creating the task right now, or stopped while doing so. */
  state: 'in_progress' | 'transferred' | 'failed' | 'uncertain';
  at: number;
  /** For in_progress and uncertain: earliest time at which it can be verified or resolved by hand. */
  verifyAfter?: number;
  /** Local date on which the task was created. */
  createdOn?: LocalDate;
  error?: string;
}

export type EntryStatus =
  | 'pending' // waiting for its transfer date
  | 'due' // will be transferred by the next run
  | 'in_progress' // being transferred right now
  | 'transferred'
  | 'failed' // safe to retry
  | 'uncertain' // TickTick may or may not have created the task; verified before any retry
  | 'disabled'
  | 'excluded' // Notion status is excluded
  | 'skipped' // expired before the baseline date
  | 'invalid'; // missing or invalid expiration date

export interface EvaluatedEntry extends NerEntry {
  override: ReminderOverride;
  /** Null when disabled. */
  leadDays: number | null;
  daysRemaining: number | null;
  transferOn: LocalDate | null;
  status: EntryStatus;
  reason: string;
  /** Name of the excluded Notion status, whatever `status` says. Drives "hide completed entries". */
  excludedStatus: string | null;
  transfer: TransferRecord | null;
}

export interface EvaluationContext {
  today: LocalDate;
  now: number;
  baseline: LocalDate;
  config: Pick<NerConfig, 'defaultLeadDays' | 'excludedStatuses'>;
}

/** Idempotency key of one entry and expiration cycle. Changing this format would recreate old tasks. */
export function transferKey(pageId: string, expiresOn: LocalDate): string {
  return `${normalizePageId(pageId)}:${expiresOn}`;
}

export function normalizePageId(pageId: string): string {
  return pageId.replaceAll('-', '').toLowerCase();
}

export function evaluateEntry(
  entry: NerEntry,
  override: ReminderOverride,
  transfer: TransferRecord | null,
  context: EvaluationContext,
): EvaluatedEntry {
  const { today, now, baseline, config } = context;
  const lead =
    override.mode === 'disabled' ? null : override.mode === 'days' ? override.days : config.defaultLeadDays;
  const { expiresOn } = entry;
  const transferOn = expiresOn !== null && lead !== null ? addDays(expiresOn, -lead) : null;
  const excludedStatus = matchExcludedStatus(entry.statuses, config.excludedStatuses);

  const finish = (status: EntryStatus, reason: string): EvaluatedEntry => ({
    ...entry,
    override,
    leadDays: lead,
    daysRemaining: expiresOn === null ? null : daysBetween(today, expiresOn),
    transferOn,
    status,
    reason,
    excludedStatus,
    transfer,
  });

  if (transfer?.state === 'transferred') {
    const when = transfer.createdOn ? ` on ${formatDayMonthYear(transfer.createdOn)}` : '';
    return finish('transferred', `Task created${when}`);
  }
  // An unresolved transfer stays visible whatever the entry's current settings are.
  if (transfer?.state === 'in_progress' && now < (transfer.verifyAfter ?? 0)) {
    return finish('in_progress', 'The task is being created');
  }
  if (transfer?.state === 'uncertain' || transfer?.state === 'in_progress') {
    return finish('uncertain', 'TickTick may or may not have created the task. It is verified before any retry.');
  }

  if (excludedStatus !== null) return finish('excluded', `Status is ${excludedStatus}`);
  if (lead === null) return finish('disabled', 'Reminder is disabled for this entry');
  if (expiresOn === null || transferOn === null) {
    return finish(
      'invalid',
      entry.expirationIssue === 'invalid' ? 'Expiration date cannot be read' : 'No expiration date',
    );
  }
  if (expiresOn < baseline) return finish('skipped', `Expired before ${formatDayMonthYear(baseline)}`);
  if (transfer?.state === 'failed') return finish('failed', transfer.error ?? 'The last transfer failed');
  if (today >= transferOn) return finish('due', 'Will be transferred by the next run');
  return finish('pending', `Transfers on ${formatDayMonthYear(transferOn)}`);
}

export function matchExcludedStatus(statuses: string[], excluded: string[]): string | null {
  const names = new Set(excluded.map((name) => name.trim().toLowerCase()));
  return statuses.find((status) => names.has(status.trim().toLowerCase())) ?? null;
}

export function hasExcludedStatuses(config: NerConfig): boolean {
  return config.statusProperty !== null && config.excludedStatuses.length > 0;
}

/** Whether a normal run creates a task. A failed transfer is repeated once its transfer date has come. */
export function isTransferable(entry: EvaluatedEntry, today: LocalDate): boolean {
  if (entry.status === 'due') return true;
  return entry.status === 'failed' && entry.transferOn !== null && today >= entry.transferOn;
}

/**
 * Whether the user may transfer this entry right away. This ignores the transfer date and the baseline, but never an
 * excluded status, a disabled reminder, a missing date, or an earlier transfer.
 */
export function canTransferNow(entry: EvaluatedEntry): boolean {
  return ['pending', 'due', 'failed', 'skipped'].includes(entry.status);
}

export interface PlannedTask {
  title: string;
  /** Always the local date on which the task is created. */
  dueDate: LocalDate;
  content: string;
}

export function buildTask(entry: Pick<NerEntry, 'title' | 'url'>, expiresOn: LocalDate, today: LocalDate): PlannedTask {
  const expiry = formatDayMonthYear(expiresOn);
  return {
    title: `${entry.title} — Expires ${expiry}`,
    dueDate: today,
    content: `${expirationLine(expiresOn)}\nNotion: ${entry.url}`,
  };
}

function expirationLine(expiresOn: LocalDate): string {
  return `Original expiration date: ${formatDayMonthYear(expiresOn)}`;
}

/**
 * Recognises a task written by `buildTask`, when verifying an unclear outcome. It relies on the description only,
 * because the title is what users edit most.
 */
export function matchesTask(content: string, url: string, expiresOn: LocalDate): boolean {
  return content.includes(url) && content.includes(expirationLine(expiresOn));
}

// --- Actions: POST /api/automations/:id/actions/:name ----------------------------------------------

export interface NerDataSource {
  id: string;
  name: string;
  url: string | null;
}

export interface NerProperty {
  id: string;
  name: string;
  type: string;
  /** Usable as the expiration date (date, or a formula or rollup that can return a date). */
  canBeExpiration: boolean;
  /** Usable as the status (status, select, multi_select). */
  canBeStatus: boolean;
  /** Option names for status-like properties. */
  options: string[];
}

export const nerActionInputs = {
  /** -> { dataSources: NerDataSource[] } */
  listDataSources: z.object({ connectionId: z.string().min(1).max(100) }),
  /** -> { dataSource: NerDataSource; properties: NerProperty[] } */
  describeDataSource: z.object({
    connectionId: z.string().min(1).max(100),
    dataSourceId: z.string().min(1).max(100),
  }),
  /**
   * -> NerEntryList. Uses the saved configuration unless a draft is given. Never has side effects. Entries with an
   * excluded status are left out by default, because reading them takes most of the time in an old database.
   */
  listEntries: z.object({ config: nerConfigSchema.optional(), includeExcluded: z.boolean().optional() }),
  /**
   * -> NerPreview, without entries that have an excluded status. Uses the saved configuration unless a draft is given.
   * Never has side effects.
   */
  preview: z.object({ config: nerConfigSchema.optional() }),
  /** -> { override: ReminderOverride } */
  setOverride: z.object({ pageId: z.string().min(1).max(100), override: overrideSchema }),
  /**
   * Manual decision for an unresolved transfer. -> { transfer: TransferRecord | null }
   * Fails with verification_pending while the original request could still be in flight.
   */
  resolveTransfer: z.object({
    pageId: z.string().min(1).max(100),
    expiresOn: localDate,
    /** 'transferred': the task exists. 'retry': it does not, so it may be created again. */
    resolution: z.enum(['transferred', 'retry']),
  }),
  /**
   * Forgets a finished transfer, so that the entry follows its settings as if it had never been transferred. Creates
   * nothing and leaves the task in TickTick alone. -> { transfer: TransferRecord | null }, null once it is forgotten.
   */
  resetTransfer: z.object({ pageId: z.string().min(1).max(100), expiresOn: localDate }),
} as const;

export interface NerEntryList {
  today: LocalDate;
  baseline: LocalDate;
  fetchedAt: number;
  entries: EvaluatedEntry[];
  /** True when there are more entries than the table can load. */
  truncated: boolean;
  /**
   * Every transfer with an unclear outcome, including those whose entry has since been deleted or given another
   * expiration date and therefore do not show up in `entries`.
   */
  unresolved: UnresolvedTransfer[];
}

export interface UnresolvedTransfer {
  pageId: string;
  expiresOn: LocalDate;
  title: string;
  url: string;
  transfer: TransferRecord;
}

export interface NerPreview extends NerEntryList {
  /** Tasks the next run would create, in creation order. At most MAX_TRANSFERS_PER_RUN; later runs do the rest. */
  tasks: { pageId: string; task: PlannedTask }[];
}

/** Transfers per run. Bounded by the external requests a Worker may make in one invocation. */
export const MAX_TRANSFERS_PER_RUN = 15;

/** Optional run input: transfer exactly these entries now, following `canTransferNow`. */
export const nerRunInputSchema = z.object({
  pageIds: z.array(z.string().min(1).max(100)).min(1).max(MAX_TRANSFERS_PER_RUN),
});
export type NerRunInput = z.infer<typeof nerRunInputSchema>;
