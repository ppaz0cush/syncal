/** Export and import of the data owned by this automation. Import merges and never deletes. */
import { z } from 'zod';
import {
  MAX_LEAD_DAYS,
  normalizePageId,
  type NerConfig,
} from '../../../shared/automations/notion-expiration-reminder';
import { formatDayMonthYear } from '../../../shared/time';
import type { AutomationContext } from '../../platform/definitions';
import { AppError } from '../../platform/errors';
import {
  baselineApplies,
  baselineSchema,
  readOverrides,
  readStoredBaseline,
  saveBaseline,
  saveOverrides,
  type Baseline,
  type StoredOverride,
} from './store';

type Context = AutomationContext<NerConfig>;

const pageId = z.string().min(1).max(100);
const backupSchema = z.object({
  version: z.literal(1),
  overrides: z
    .array(
      z.discriminatedUnion('mode', [
        z.object({ pageId, mode: z.literal('days'), days: z.int().min(0).max(MAX_LEAD_DAYS) }),
        z.object({ pageId, mode: z.literal('disabled') }),
      ]),
    )
    // Written in one statement, which D1 limits to 2 MB.
    .max(20_000),
  baseline: baselineSchema.nullable(),
});
type Backup = z.infer<typeof backupSchema>;

export async function exportData(ctx: Context): Promise<Backup> {
  const overrides = [...(await readOverrides(ctx))].map(([id, override]) => ({ pageId: id, ...override }));
  return { version: 1, overrides, baseline: await readStoredBaseline(ctx) };
}

export async function importData(
  ctx: Context,
  data: unknown,
  { dryRun }: { dryRun: boolean },
): Promise<{ changes: string[]; warnings: string[] }> {
  const parsed = backupSchema.safeParse(data);
  if (!parsed.success) {
    throw new AppError(
      'invalid_input',
      'The reminder data in this file is invalid or was written by a newer version.',
      400,
      parsed.error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join('.'), message })),
    );
  }
  const changes: string[] = [];
  const warnings: string[] = [];

  const current = await readOverrides(ctx);
  const changed = new Map<string, StoredOverride>();
  for (const { pageId: id, ...override } of parsed.data.overrides) {
    const key = normalizePageId(id);
    if (!isSame(current.get(key), override)) changed.set(key, override);
    else changed.delete(key);
  }
  const replaced = [...changed.keys()].filter((key) => current.has(key)).length;
  const added = changed.size - replaced;
  if (added > 0) changes.push(`${count(added, 'reminder setting')} added`);
  if (replaced > 0) changes.push(`${count(replaced, 'reminder setting')} replaced`);

  const local = await readStoredBaseline(ctx);
  const baseline = chooseBaseline(ctx.config, local, parsed.data.baseline);
  if (baseline !== local && baseline !== null) {
    changes.push(`Entries that expired before ${formatDayMonthYear(baseline.date)} are ignored`);
  } else if (parsed.data.baseline && local && !isSameScope(parsed.data.baseline, local)) {
    warnings.push('The first-use date in the file belongs to another database or property, so it was not imported.');
  }

  if (!dryRun) {
    if (changed.size > 0) await saveOverrides(ctx, changed);
    if (baseline !== null && baseline !== local) await saveBaseline(ctx, baseline);
  }
  return { changes, warnings };
}

/** Returns `local` itself when it stays. The earlier date wins, so that no entry is missed after a restore. */
function chooseBaseline(config: NerConfig, local: Baseline | null, imported: Baseline | null): Baseline | null {
  if (!imported) return local;
  if (!local) return imported;
  if (isSameScope(local, imported)) return imported.date < local.date ? imported : local;
  return baselineApplies(imported, config) && !baselineApplies(local, config) ? imported : local;
}

function isSameScope(a: Baseline, b: Baseline): boolean {
  return (
    normalizePageId(a.dataSourceId) === normalizePageId(b.dataSourceId) &&
    a.expirationPropertyId === b.expirationPropertyId
  );
}

function isSame(a: StoredOverride | undefined, b: StoredOverride): boolean {
  return a?.mode === b.mode && (b.mode !== 'days' || (a.mode === 'days' && a.days === b.days));
}

function count(amount: number, noun: string): string {
  return `${amount} ${noun}${amount === 1 ? '' : 's'}`;
}
