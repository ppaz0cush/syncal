import type {
  ConnectionInfo,
  ConnectionStatus,
  ConnectionTestResponse,
  ConnectionTestResult,
  CreateConnectionInput,
  IntegrationInfo,
  UpdateConnectionInput,
} from '../../shared/api';
import type { UsageReport } from '../../shared/usage';
import type { Env } from '../env';
import { loadAutomations, usesConnection, type Automation } from './automations';
import { failedTest } from './connection-test';
import type { IntegrationContext, IntegrationDefinition, OpenConnection } from './definitions';
import { AppError, IntegrationError, logUnexpected, toSafeError } from './errors';
import { CallBudget } from './http';
import { integrationRegistry } from './registry';
import { loadSettings } from './settings';
import { invalidInput, type InputProblem } from './validation';
import { currentPrefix, decryptCredentials, encryptCredentials } from './vault';

interface ConnectionRow {
  id: string;
  integration: string;
  name: string;
  credentials_enc: string;
  credentials_set_at: number;
  account_label: string | null;
  status: ConnectionStatus;
  status_message: string | null;
  last_checked_at: number | null;
  created_at: number;
  updated_at: number;
}

const COLUMNS = `id, integration, name, credentials_enc, credentials_set_at, account_label, status, status_message,
  last_checked_at, created_at, updated_at`;

const notFound = () => new AppError('not_found', 'This connection does not exist.', 404);
const nameTaken = () => new AppError('name_taken', 'Another connection already has this name.', 409);

export function listIntegrations(): IntegrationInfo[] {
  return [...integrationRegistry.values()].map((integration) => ({
    id: integration.id,
    name: integration.name,
    description: integration.description,
    credentialFields: integration.credentialFields,
    ...(integration.setupUrl ? { setupUrl: integration.setupUrl } : {}),
    setupSteps: integration.setupSteps,
    diagnostics: integration.diagnostics
      ? { label: integration.diagnostics.label, description: integration.diagnostics.description }
      : null,
    hasUsage: integration.usage !== undefined,
  }));
}

function toInfo(row: ConnectionRow, automations: Automation[]): ConnectionInfo {
  return {
    id: row.id,
    integration: row.integration,
    name: row.name,
    accountLabel: row.account_label,
    status: row.status,
    statusMessage: row.status_message,
    lastCheckedAt: row.last_checked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    usedBy: usersOf(row.id, automations),
  };
}

function usersOf(connectionId: string, automations: Automation[]): { automationId: string; name: string }[] {
  return automations
    .filter((automation) => usesConnection(automation, connectionId))
    .map(({ definition }) => ({ automationId: definition.type, name: definition.name }));
}

export async function listConnections(env: Env): Promise<ConnectionInfo[]> {
  const [{ results }, automations] = await Promise.all([
    env.DB.prepare(`SELECT ${COLUMNS} FROM connections ORDER BY integration, name`).all<ConnectionRow>(),
    loadAutomations(env),
  ]);
  return results.map((row) => toInfo(row, automations));
}

async function getConnection(env: Env, id: string): Promise<ConnectionInfo> {
  const [row, automations] = await Promise.all([requireRow(env.DB, id), loadAutomations(env)]);
  return toInfo(row, automations);
}

/** The connection is saved even when the test that follows fails. */
export async function createConnection(env: Env, input: CreateConnectionInput): Promise<ConnectionInfo> {
  const integration = integrationRegistry.get(input.integration);
  if (!integration) throw invalidInput([{ path: 'integration', message: 'Unknown integration' }]);
  checkCredentials(integration, input.credentials);

  const id = crypto.randomUUID();
  const { meta } = await env.DB.prepare(
    `INSERT INTO connections (id, integration, name, credentials_enc, credentials_set_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?5) ON CONFLICT (integration, name) DO NOTHING`,
  )
    .bind(id, integration.id, input.name, await encryptCredentials(env, id, input.credentials), Date.now())
    .run();
  if (meta.changes === 0) throw nameTaken();
  return (await testConnection(env, id)).connection;
}

export async function updateConnection(env: Env, id: string, input: UpdateConnectionInput): Promise<ConnectionInfo> {
  const row = await requireRow(env.DB, id);
  if (input.credentials) checkCredentials(requireIntegration(row), input.credentials);

  if (input.name !== undefined) {
    const { meta } = await env.DB.prepare('UPDATE OR IGNORE connections SET name = ?2, updated_at = ?3 WHERE id = ?1')
      .bind(id, input.name, Date.now())
      .run();
    if (meta.changes === 0) throw nameTaken();
  }
  if (!input.credentials) return getConnection(env, id);

  await env.DB.prepare(
    `UPDATE connections SET credentials_enc = ?2, credentials_set_at = ?3, status = 'untested', status_message = NULL,
       account_label = NULL, last_checked_at = NULL, updated_at = ?3 WHERE id = ?1`,
  )
    .bind(id, await encryptCredentials(env, id, input.credentials), Date.now())
    .run();
  return (await testConnection(env, id)).connection;
}

export async function deleteConnection(env: Env, id: string): Promise<void> {
  const { usedBy } = await getConnection(env, id);
  if (usedBy.length > 0) {
    const names = usedBy.map(({ name }) => name).join(', ');
    throw new AppError('connection_in_use', `This connection is used by ${names}.`, 409, { automations: usedBy });
  }
  await env.DB.prepare('DELETE FROM connections WHERE id = ?1').bind(id).run();
}

export function testConnection(env: Env, id: string): Promise<ConnectionTestResponse> {
  return check(env, id, (integration) => integration.test);
}

export function diagnoseConnection(env: Env, id: string): Promise<ConnectionTestResponse> {
  return check(env, id, (integration) => {
    if (integration.diagnostics) return integration.diagnostics.run;
    throw new AppError('not_supported', `${integration.name} has no diagnostics.`, 400);
  });
}

async function check(
  env: Env,
  id: string,
  select: (integration: IntegrationDefinition<any>) => IntegrationDefinition<any>['test'],
): Promise<ConnectionTestResponse> {
  const row = await requireRow(env.DB, id);
  const integration = requireIntegration(row);
  const perform = select(integration);
  const { timeZone } = await loadSettings(env.DB);
  // The outcome is saved below, so rejected credentials need no extra write.
  const ctx = { env, budget: new CallBudget(), now: Date.now, timeZone, onError: async () => {} };

  let result: ConnectionTestResult;
  try {
    const credentials = await decryptCredentials(env, id, row.credentials_enc);
    result = await perform(integration.createClient(credentials, ctx), ctx);
  } catch (error) {
    logUnexpected(`${integration.id}.test`, error);
    result =
      error instanceof IntegrationError
        ? failedTest(error)
        : { status: 'error', message: toSafeError(error).message, checks: [] };
  }

  // Credentials that were replaced during the test must not get the result of the old ones.
  await env.DB.prepare(
    `UPDATE connections SET status = ?3, status_message = ?4, account_label = COALESCE(?5, account_label),
       last_checked_at = ?6 WHERE id = ?1 AND credentials_enc = ?2`,
  )
    .bind(id, row.credentials_enc, result.status, result.message, result.accountLabel ?? null, Date.now())
    .run();
  return { connection: await getConnection(env, id), result };
}

/** How much of its free limits the account of a connection has used. Read from the service each time, never stored. */
export async function readUsage(env: Env, id: string): Promise<UsageReport> {
  const row = await requireRow(env.DB, id);
  const integration = requireIntegration(row);
  if (!integration.usage) throw new AppError('not_supported', `${integration.name} does not report any usage.`, 400);
  const { timeZone } = await loadSettings(env.DB);
  const { client, ctx } = await connect(env, integration, row, { budget: new CallBudget(), timeZone });
  return integration.usage(client, ctx);
}

/** Client for a saved connection, for use by an automation. */
export async function openClient<Client>(
  env: Env,
  integration: IntegrationDefinition<Client>,
  connectionId: string,
  limits: Pick<IntegrationContext, 'budget' | 'timeZone'>,
): Promise<OpenConnection<Client>> {
  const row = await findRow(env.DB, connectionId);
  if (row?.integration !== integration.id) {
    const message = `The selected ${integration.name} connection does not exist any more. Choose another one.`;
    throw new AppError('connection_missing', message, 409);
  }
  const { client } = await connect(env, integration, row, limits);
  return { client, credentialsSetAt: row.credentials_set_at };
}

async function connect<Client>(
  env: Env,
  integration: IntegrationDefinition<Client>,
  { id, credentials_enc: envelope }: ConnectionRow,
  { budget, timeZone }: Pick<IntegrationContext, 'budget' | 'timeZone'>,
): Promise<{ client: Client; ctx: IntegrationContext }> {
  const credentials = await decryptCredentials(env, id, envelope);
  const ctx: IntegrationContext = {
    env,
    budget,
    now: Date.now,
    timeZone,
    onError: (error) => markRejected(env.DB, id, envelope, error),
  };
  return { client: integration.createClient(credentials, ctx), ctx };
}

async function markRejected(db: D1Database, id: string, envelope: string, error: IntegrationError): Promise<void> {
  if (error.kind !== 'auth') return;
  try {
    await db
      .prepare(
        `UPDATE connections SET status = 'auth_error', status_message = ?3, last_checked_at = ?4
         WHERE id = ?1 AND credentials_enc = ?2`,
      )
      .bind(id, envelope, error.message, Date.now())
      .run();
  } catch (failure) {
    // The caller has to see the original error, which decides about retries.
    logUnexpected('connections.markRejected', failure);
  }
}

/** After a change of ENCRYPTION_KEY: rewrites everything that was encrypted with the previous key. */
export async function reencryptConnections(env: Env): Promise<void> {
  const prefix = await currentPrefix(env);
  const { results } = await env.DB.prepare(
    'SELECT id, credentials_enc FROM connections WHERE substr(credentials_enc, 1, length(?1)) <> ?1',
  )
    .bind(prefix)
    .all<Pick<ConnectionRow, 'id' | 'credentials_enc'>>();
  for (const { id, credentials_enc: envelope } of results) {
    try {
      const credentials = await decryptCredentials(env, id, envelope);
      await env.DB.prepare('UPDATE connections SET credentials_enc = ?3 WHERE id = ?1 AND credentials_enc = ?2')
        .bind(id, envelope, await encryptCredentials(env, id, credentials))
        .run();
    } catch (error) {
      logUnexpected('connections.reencrypt', error);
    }
  }
}

function checkCredentials(integration: IntegrationDefinition<any>, credentials: Record<string, string>): void {
  const expected = new Set(integration.credentialFields.map(({ key }) => key));
  const problems: InputProblem[] = [];
  for (const key of expected) {
    if (!Object.hasOwn(credentials, key)) problems.push({ path: `credentials.${key}`, message: 'Enter a value' });
  }
  for (const key of Object.keys(credentials)) {
    if (!expected.has(key)) problems.push({ path: `credentials.${key}`, message: 'Unknown field' });
  }
  if (problems.length > 0) throw invalidInput(problems);
}

function requireIntegration(row: ConnectionRow): IntegrationDefinition<any> {
  const integration = integrationRegistry.get(row.integration);
  if (!integration) throw new AppError('not_supported', 'This integration is not part of the app any more.', 409);
  return integration;
}

function findRow(db: D1Database, id: string): Promise<ConnectionRow | null> {
  return db.prepare(`SELECT ${COLUMNS} FROM connections WHERE id = ?1`).bind(id).first<ConnectionRow>();
}

async function requireRow(db: D1Database, id: string): Promise<ConnectionRow> {
  const row = await findRow(db, id);
  if (!row) throw notFound();
  return row;
}
