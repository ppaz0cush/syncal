import type { AutomationDetail, AutomationSummary, ReadinessIssue, RunInfo } from '../../shared/api';
import { scheduleSchema, type Schedule } from '../../shared/schedule';
import { automationRegistry } from '../automations/registry';
import type { Env } from '../env';
import type { AutomationDefinition } from './definitions';
import { AppError, logUnexpected } from './errors';
import { parseInput, parseJson } from './validation';

export interface AutomationRow {
  id: string;
  enabled: number;
  schedule: string;
  config: string;
  config_version: number;
  next_run_at: number | null;
  follow_up_at: number | null;
  follow_up_input: string | null;
  follow_up_attempts: number;
  updated_at: number;
}

const COLUMNS = `id, enabled, schedule, config, config_version, next_run_at, follow_up_at, follow_up_input,
  follow_up_attempts, updated_at`;

export interface Automation {
  definition: AutomationDefinition<any>;
  row: AutomationRow;
  schedule: Schedule;
  /** Null while the stored configuration cannot be used. `issues` then says why. */
  config: { value: any } | null;
  /** What has to be fixed before it can run. */
  issues: ReadinessIssue[];
}

const CONFIG_NEWER: ReadinessIssue = {
  code: 'config_newer',
  message: 'The saved configuration was written by a newer version of syncal. Update the app to use it.',
};

export const notReady = (issues: ReadinessIssue[]) =>
  new AppError('not_ready', 'The automation is not ready to run. Complete its configuration first.', 409, issues);

const configNewer = () => new AppError(CONFIG_NEWER.code, CONFIG_NEWER.message, 409);

export const isNewer = ({ row, definition }: Automation) => row.config_version > definition.configVersion;

export function requireDefinition(id: string): AutomationDefinition<any> {
  const definition = automationRegistry.get(id);
  if (!definition) throw new AppError('not_found', 'This automation does not exist.', 404);
  return definition;
}

/** Every registered automation. Rows of types that are no longer registered stay untouched. */
export function loadAutomations(env: Env): Promise<Automation[]> {
  return load(env, [...automationRegistry.values()]);
}

export async function loadAutomation(env: Env, id: string): Promise<Automation> {
  const [automation] = await load(env, [requireDefinition(id)]);
  return automation!;
}

async function load(env: Env, definitions: AutomationDefinition<any>[]): Promise<Automation[]> {
  const db = env.DB;
  const read = async () => {
    const [rows, connections] = await db.batch<{ id: string }>([
      db
        .prepare(`SELECT ${COLUMNS} FROM automations WHERE id IN (SELECT value FROM json_each(?1))`)
        .bind(JSON.stringify(definitions.map(({ type }) => type))),
      db.prepare('SELECT id FROM connections'),
    ]);
    return {
      rows: new Map((rows!.results as AutomationRow[]).map((row) => [row.id, row])),
      connections: new Set(connections!.results.map(({ id }) => id)),
    };
  };

  let stored = await read();
  const missing = definitions.filter(({ type }) => !stored.rows.has(type));
  if (missing.length > 0) {
    await db.batch(missing.map((definition) => createStatement(db, definition)));
    stored = await read();
  }
  return Promise.all(
    definitions.map((definition) => open(db, definition, stored.rows.get(definition.type)!, stored.connections)),
  );
}

function createStatement(db: D1Database, definition: AutomationDefinition<any>): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO automations (id, type, enabled, schedule, config, config_version, created_at, updated_at)
       VALUES (?1, ?1, 0, ?2, ?3, ?4, ?5, ?5)`,
    )
    .bind(
      definition.type,
      JSON.stringify(definition.defaultSchedule),
      JSON.stringify(definition.defaultConfig),
      definition.configVersion,
      Date.now(),
    );
}

async function open(
  db: D1Database,
  definition: AutomationDefinition<any>,
  row: AutomationRow,
  connections: Set<string>,
): Promise<Automation> {
  const issues: ReadinessIssue[] = [];
  const schedule = scheduleSchema.safeParse(parseJson(row.schedule));
  if (!schedule.success) {
    issues.push({ code: 'schedule_invalid', message: 'The saved schedule cannot be read. Choose a new one.' });
  }

  const config = upgradeConfig(definition, parseJson(row.config), row.config_version);
  if ('issue' in config) {
    issues.push(config.issue);
  } else {
    issues.push(...checkConfig(definition, config.value, connections));
    if (row.config_version < definition.configVersion) {
      const upgraded = JSON.stringify(config.upgraded);
      await db
        .prepare(
          `UPDATE automations SET config = ?2, config_version = ?3
           WHERE id = ?1 AND config = ?4 AND config_version = ?5`,
        )
        .bind(row.id, upgraded, definition.configVersion, row.config, row.config_version)
        .run();
      row = { ...row, config: upgraded, config_version: definition.configVersion };
    }
  }
  return {
    definition,
    row,
    schedule: schedule.success ? schedule.data : { kind: 'manual' },
    config: 'issue' in config ? null : { value: config.value },
    issues,
  };
}

/** `upgraded` is the migrated value before validation, which would drop keys that the schema does not know. */
export function upgradeConfig(
  definition: AutomationDefinition<any>,
  stored: unknown,
  version: number,
): { value: any; upgraded: unknown } | { issue: ReadinessIssue } {
  if (version > definition.configVersion) return { issue: CONFIG_NEWER };
  try {
    const upgraded = version < definition.configVersion ? definition.migrateConfig(stored, version) : stored;
    const parsed = definition.configSchema.safeParse(upgraded);
    if (parsed.success) return { value: parsed.data, upgraded };
  } catch (error) {
    logUnexpected(`${definition.type}.migrateConfig`, error);
  }
  return {
    issue: { code: 'config_invalid', message: 'The saved configuration cannot be read. Save it again to repair it.' },
  };
}

/** Never throws, so that a faulty automation cannot take the others down. */
export function checkConfig(
  definition: AutomationDefinition<any>,
  config: any,
  connections: Set<string>,
): ReadinessIssue[] {
  try {
    const issues = [...definition.readiness(config)];
    if (definition.connectionIds(config).some((id) => id && !connections.has(id))) {
      issues.push({
        code: 'connection_missing',
        message: 'A selected connection does not exist any more. Choose another one.',
      });
    }
    return issues;
  } catch (error) {
    logUnexpected(`${definition.type}.readiness`, error);
    return [{ code: 'readiness_failed', message: 'The configuration could not be checked because of an internal error.' }];
  }
}

/** Exactly what is stored, even when this version of the app cannot use it. */
export const storedConfig = (row: AutomationRow): unknown => parseJson(row.config) ?? null;

export function usesConnection({ definition, row, config }: Automation, connectionId: string): boolean {
  try {
    if (config) return definition.connectionIds(config.value).includes(connectionId);
  } catch (error) {
    logUnexpected(`${definition.type}.connectionIds`, error);
  }
  // Unreadable: better to protect a connection too much than to delete one that is still needed.
  return row.config.includes(connectionId);
}

/** Changes nothing when the automation is enabled and the configuration is not `ready`. */
export function configStatement(
  db: D1Database,
  definition: AutomationDefinition<any>,
  config: unknown,
  ready: boolean,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE automations SET config = ?2, config_version = ?3, updated_at = ?4
       WHERE id = ?1 AND config_version <= ?3 AND (enabled = 0 OR ?5 = 1)`,
    )
    .bind(definition.type, JSON.stringify(config), definition.configVersion, Date.now(), ready ? 1 : 0);
}

export async function saveConfig(env: Env, id: string, input: unknown): Promise<void> {
  const automation = await loadAutomation(env, id);
  const { definition } = automation;
  if (isNewer(automation)) throw configNewer();

  const config = parseInput(definition.configSchema, input, 'config');
  const { results } = await env.DB.prepare('SELECT id FROM connections').all<{ id: string }>();
  const issues = checkConfig(definition, config, new Set(results.map((connection) => connection.id)));
  const { meta } = await configStatement(env.DB, definition, config, issues.length === 0).run();
  if (meta.changes === 0) throw issues.length > 0 ? notReady(issues) : configNewer();
}

/** `nextRunAt` is ignored while the automation is disabled. */
export function scheduleStatement(
  db: D1Database,
  id: string,
  schedule: Schedule,
  nextRunAt: number | null,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE automations SET schedule = ?2, next_run_at = CASE WHEN enabled = 1 THEN ?3 END, updated_at = ?4
       WHERE id = ?1`,
    )
    .bind(id, JSON.stringify(schedule), nextRunAt, Date.now());
}

export function toSummary({ definition, row, schedule, issues }: Automation, lastRun: RunInfo | null): AutomationSummary {
  return {
    id: row.id,
    type: definition.type,
    name: definition.name,
    description: definition.description,
    enabled: row.enabled === 1,
    schedule,
    nextRunAt: row.enabled ? row.next_run_at : null,
    followUpAt: row.follow_up_at,
    lastRun,
    issues,
  };
}

export function toDetail(automation: Automation, lastRun: RunInfo | null): AutomationDetail {
  const { row, config } = automation;
  return {
    ...toSummary(automation, lastRun),
    config: config ? config.value : storedConfig(row),
    updatedAt: row.updated_at,
  };
}
