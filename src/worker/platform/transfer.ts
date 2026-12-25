/** Export and import of everything the user manages, without secrets. */
import { z } from 'zod';
import {
  EXPORT_FORMAT,
  EXPORT_VERSION,
  importInputSchema,
  type AppSettings,
  type ExportFile,
  type ImportReport,
} from '../../shared/api';
import { describeSchedule, nextRunAfter } from '../../shared/schedule';
import type { Env } from '../env';
import { integrationRegistry } from '../integrations/registry';
import {
  checkConfig,
  configStatement,
  isNewer,
  loadAutomations,
  scheduleStatement,
  storedConfig,
  upgradeConfig,
  type Automation,
} from './automations';
import { createContext } from './context';
import type { AutomationContext } from './definitions';
import type { EffectLedger, EffectState, LedgerEntry } from './effects';
import { updateRunners } from './runners';
import { loadSettings, settingsStatements } from './settings';
import { invalidInput, parseInput } from './validation';

type ConnectionName = ExportFile['connections'][number];
type ImportedAutomation = ExportFile['automations'][number];

async function loadConnectionNames(db: D1Database): Promise<ConnectionName[]> {
  const { results } = await db
    .prepare('SELECT id, integration, name FROM connections ORDER BY integration, name')
    .all<ConnectionName>();
  return results;
}

export async function exportFile(env: Env): Promise<ExportFile> {
  const [settings, connections, automations] = await Promise.all([
    loadSettings(env.DB),
    loadConnectionNames(env.DB),
    loadAutomations(env),
  ]);
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: Date.now(),
    settings,
    connections,
    automations: await Promise.all(
      automations.map(async (automation) => {
        const { definition, row, schedule, config } = automation;
        // The module's data does not depend on the configuration, so it is exported even when that is unreadable.
        const ctx = createContext(env, automation, config?.value ?? definition.defaultConfig, settings.timeZone);
        return {
          id: row.id,
          type: definition.type,
          schedule,
          config: storedConfig(row),
          configVersion: row.config_version,
          ...(definition.exportData ? { data: await definition.exportData(ctx) } : {}),
          effects: (await ctx.effects.exportEntries()).map(({ key, state, request, result, at }) => ({
            key,
            state,
            request,
            result,
            at,
          })),
        };
      }),
    ),
  };
}

/** Everything an import is going to do. A dry run stops here, so its report cannot differ from the real one. */
interface ImportPlan {
  changes: string[];
  warnings: string[];
  /** Settings, configurations and schedules. */
  statements: D1PreparedStatement[];
  timeZoneChanged: boolean;
  modules: {
    ctx: AutomationContext<any>;
    effects: LedgerEntry[];
    importData?: () => Promise<unknown>;
    activate?: () => Promise<void>;
  }[];
}

export async function importFile(env: Env, body: unknown): Promise<ImportReport> {
  const { file, dryRun } = parseInput(importInputSchema, body);
  const plan = await planImport(env, file);
  if (!dryRun) await applyImport(env, plan);
  return { dryRun, changes: plan.changes, warnings: plan.warnings };
}

async function applyImport(env: Env, plan: ImportPlan): Promise<void> {
  // The ledger comes first: from then on nothing can be repeated, even if the import stops half-way.
  for (const { ctx, effects } of plan.modules) {
    if (effects.length > 0) await ctx.effects.restoreEntries(effects);
  }
  if (plan.statements.length > 0) await env.DB.batch(plan.statements);
  for (const { importData, activate } of plan.modules) {
    await importData?.();
    await activate?.();
  }
  await updateRunners(env, plan.timeZoneChanged ? 'reschedule' : 'sync');
}

async function planImport(env: Env, file: ExportFile): Promise<ImportPlan> {
  const plan: ImportPlan = { changes: [], warnings: [], statements: [], timeZoneChanged: false, modules: [] };
  if (file.version > EXPORT_VERSION) {
    plan.warnings.push('The file was made by a newer version of syncal. Parts that are unknown here are ignored.');
  }

  const [settings, connections, automations] = await Promise.all([
    loadSettings(env.DB),
    loadConnectionNames(env.DB),
    loadAutomations(env),
  ]);
  planSettings(env, plan, settings, file.settings);
  const timeZone = file.settings.timeZone ?? settings.timeZone;

  for (const { id, integration, name } of file.connections) {
    const exists = connections.some(
      (here) => here.id === id || (here.integration === integration && here.name === name),
    );
    if (exists) continue;
    const service = integrationRegistry.get(integration)?.name ?? integration;
    plan.warnings.push(`Connection "${name}" (${service}): files contain no credentials. Add the connection again.`);
  }

  const seen = new Set<string>();
  for (const [index, imported] of file.automations.entries()) {
    if (seen.has(imported.type)) {
      throw invalidInput([{ path: `file.automations.${index}.type`, message: 'This automation is listed twice' }]);
    }
    seen.add(imported.type);
    const automation = automations.find(({ definition }) => definition.type === imported.type);
    if (automation) await planAutomation(env, plan, { file, imported, index, automation, connections, timeZone });
    else plan.warnings.push(`Unknown automation "${imported.type}": skipped.`);
  }
  return plan;
}

function planSettings(env: Env, plan: ImportPlan, current: AppSettings, imported: Partial<AppSettings>): void {
  const { timeZone = current.timeZone, retentionDays = current.retentionDays } = imported;
  if (timeZone !== current.timeZone) {
    plan.timeZoneChanged = true;
    plan.changes.push(`Time zone: ${current.timeZone} → ${timeZone}`);
    plan.statements.push(...settingsStatements(env.DB, { timeZone }));
  }
  if (retentionDays !== current.retentionDays) {
    plan.changes.push(`Days to keep history: ${current.retentionDays} → ${retentionDays}`);
    plan.statements.push(...settingsStatements(env.DB, { retentionDays }));
  }
}

async function planAutomation(
  env: Env,
  plan: ImportPlan,
  {
    file,
    imported,
    index,
    automation,
    connections,
    timeZone,
  }: {
    file: ExportFile;
    imported: ImportedAutomation;
    index: number;
    automation: Automation;
    connections: ConnectionName[];
    timeZone: string;
  },
): Promise<void> {
  const { definition, row, schedule } = automation;
  const change = (text: string) => plan.changes.push(`${definition.name}: ${text}`);
  const warn = (text: string) => plan.warnings.push(`${definition.name}: ${text}`);

  if (JSON.stringify(imported.schedule) !== JSON.stringify(schedule)) {
    change(`schedule ${describeSchedule(schedule)} → ${describeSchedule(imported.schedule)}`);
    const next = nextRunAfter(imported.schedule, Date.now(), timeZone);
    plan.statements.push(scheduleStatement(env.DB, row.id, imported.schedule, next));
  }

  let config = automation.config?.value ?? definition.defaultConfig;
  const upgraded = upgradeConfig(definition, imported.config, imported.configVersion);
  if ('issue' in upgraded) {
    warn(
      upgraded.issue.code === 'config_newer'
        ? 'the configuration in the file is from a newer version of syncal and was skipped.'
        : 'the configuration in the file is not valid and was skipped.',
    );
  } else if (isNewer(automation)) {
    warn('the configuration here is from a newer version of syncal and was kept.');
  } else {
    const known = new Set(connections.map(({ id }) => id));
    const issues = checkConfig(definition, upgraded.value, known);
    if (issues.some(({ code }) => code === 'connection_missing')) {
      const names = definition
        .connectionIds(upgraded.value)
        .filter((id) => id && !known.has(id))
        .map((id) => `"${file.connections.find((connection) => connection.id === id)?.name ?? id}"`);
      warn(`the configuration uses connections that do not exist here (${names.join(', ')}). Select others.`);
    }
    if (JSON.stringify(upgraded.value) !== JSON.stringify(automation.config?.value)) {
      if (row.enabled && issues.length > 0) {
        warn('the current configuration was kept, because the automation is enabled and could not run with the other one.');
      } else {
        config = upgraded.value;
        change('configuration replaced');
        plan.statements.push(configStatement(env.DB, definition, config, issues.length === 0));
      }
    }
  }

  const ctx = createContext(env, automation, config, timeZone);
  const effects = await selectNewEffects(ctx.effects, imported.effects);
  if (effects.length > 0) change(`${effects.length} records of earlier operations added, so that they are not repeated`);

  const { data } = imported;
  const { importData } = definition;
  const activate = row.enabled ? async () => definition.onActivate?.(ctx) : undefined;
  if (data === undefined || !importData) {
    plan.modules.push({ ctx, effects, activate });
    return;
  }
  try {
    const report = await importData(ctx, data, { dryRun: true });
    report.changes.forEach(change);
    report.warnings.forEach(warn);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const path = `file.automations.${index}.data`;
    throw invalidInput(error.issues.map((issue) => ({ path: [path, ...issue.path].join('.'), message: issue.message })));
  }
  plan.modules.push({ ctx, effects, activate, importData: () => importData(ctx, data, { dryRun: false }) });
}

/** The entries that restoreEntries() would add or upgrade. */
async function selectNewEffects(ledger: EffectLedger, entries: LedgerEntry[]): Promise<LedgerEntry[]> {
  const states = new Map<string, EffectState>();
  for (let start = 0; start < entries.length; start += 1000) {
    const records = await ledger.getMany(entries.slice(start, start + 1000).map(({ key }) => key));
    for (const [key, { state }] of records) states.set(key, state);
  }
  return entries.filter(({ key, state }) => {
    const here = states.get(key);
    const isNew = here === undefined || (state === 'done' ? here !== 'done' : here === 'failed');
    if (isNew) states.set(key, state);
    return isNew;
  });
}
