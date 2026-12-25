/** Data owned by this automation: reminder settings per entry, and the baseline date. */
import { z } from 'zod';
import {
  normalizePageId,
  overrideSchema,
  type NerConfig,
  type ReminderOverride,
} from '../../../shared/automations/notion-expiration-reminder';
import { isLocalDate, toLocalDate, type LocalDate } from '../../../shared/time';
import type { AutomationContext } from '../../platform/definitions';

type Context = AutomationContext<NerConfig>;

// --- Overrides ------------------------------------------------------------------------------------

export type StoredOverride = Exclude<ReminderOverride, { mode: 'default' }>;

/** By normalised page id. Rows of entries that are gone from Notion are kept, because they may come back. */
export async function readOverrides(ctx: Context): Promise<Map<string, StoredOverride>> {
  const { results } = await ctx.db
    .prepare('SELECT page_id, mode, days FROM ner_overrides WHERE automation_id = ?1 ORDER BY page_id')
    .bind(ctx.automationId)
    .all<{ page_id: string; mode: string; days: number | null }>();
  const overrides = new Map<string, StoredOverride>();
  for (const row of results) {
    const override = overrideSchema.parse({ mode: row.mode, days: row.days ?? undefined });
    if (override.mode !== 'default') overrides.set(row.page_id, override);
  }
  return overrides;
}

export async function saveOverride(ctx: Context, pageId: string, override: ReminderOverride): Promise<void> {
  if (override.mode !== 'default') return saveOverrides(ctx, new Map([[pageId, override]]));
  await ctx.db
    .prepare('DELETE FROM ner_overrides WHERE automation_id = ?1 AND page_id = ?2')
    .bind(ctx.automationId, normalizePageId(pageId))
    .run();
}

export async function saveOverrides(ctx: Context, overrides: Map<string, StoredOverride>): Promise<void> {
  const rows = [...overrides].map(([pageId, override]) => ({
    pageId: normalizePageId(pageId),
    mode: override.mode,
    days: override.mode === 'days' ? override.days : null,
  }));
  // One statement, so that an import is applied completely or not at all. "WHERE true" is required by SQLite's parser.
  await ctx.db
    .prepare(
      `INSERT INTO ner_overrides (automation_id, page_id, mode, days, updated_at)
       SELECT ?1, value ->> 'pageId', value ->> 'mode', value ->> 'days', ?3 FROM json_each(?2) WHERE true
       ON CONFLICT (automation_id, page_id) DO UPDATE SET
         mode = excluded.mode, days = excluded.days, updated_at = excluded.updated_at`,
    )
    .bind(ctx.automationId, JSON.stringify(rows), ctx.now())
    .run();
}

// --- Baseline -------------------------------------------------------------------------------------

/**
 * Entries that expired before this date are not transferred, so that neither the first use nor another data source
 * floods TickTick with old entries. It is only valid for the data source and expiration property it was set for.
 */
export const baselineSchema = z.object({
  date: z.string().refine(isLocalDate),
  dataSourceId: z.string().min(1).max(100),
  expirationPropertyId: z.string().min(1).max(200),
});
export type Baseline = z.infer<typeof baselineSchema>;

export async function readStoredBaseline(ctx: Context): Promise<Baseline | null> {
  return baselineSchema.safeParse((await ctx.getState()).baseline).data ?? null;
}

export async function saveBaseline(ctx: Context, baseline: Baseline): Promise<void> {
  await ctx.setState({ baseline });
}

export function baselineApplies(baseline: Baseline, config: NerConfig): boolean {
  return (
    config.dataSource !== null &&
    normalizePageId(baseline.dataSourceId) === normalizePageId(config.dataSource.id) &&
    baseline.expirationPropertyId === config.expirationProperty?.id
  );
}

/** The baseline for a configuration, which may be an unsaved draft. Writes nothing. */
export async function resolveBaseline(ctx: Context, config: NerConfig): Promise<LocalDate> {
  if (config.ignoreExpiredBefore !== null) return config.ignoreExpiredBefore;
  const stored = await readStoredBaseline(ctx);
  return stored && baselineApplies(stored, config) ? stored.date : toLocalDate(ctx.now(), ctx.timeZone);
}

/** Remembers today as the first use of the current data source and property, unless that is known already. */
export async function ensureBaseline(ctx: Context): Promise<void> {
  const { dataSource, expirationProperty } = ctx.config;
  if (!dataSource || !expirationProperty) return;
  const stored = await readStoredBaseline(ctx);
  if (stored && baselineApplies(stored, ctx.config)) return;
  await saveBaseline(ctx, {
    date: toLocalDate(ctx.now(), ctx.timeZone),
    dataSourceId: dataSource.id,
    expirationPropertyId: expirationProperty.id,
  });
}
