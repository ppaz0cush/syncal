/**
 * The three extension points of the application.
 *
 * - An integration knows how to talk to one external service. It knows nothing about automations.
 * - An automation owns its business rules, configuration, actions and data. It uses integrations through
 *   `ctx.connect(...)` and never touches credentials.
 * - An MCP server offers tools to AI apps at its own address. It uses integrations too.
 *
 * The platform owns scheduling, run history, retries, sessions, encryption and the effect ledger.
 */
import type { z } from 'zod';
import type { CredentialField, ConnectionTestResult, ReadinessIssue, RunItemStatus, RunTrigger } from '../../shared/api';
import type { Schedule } from '../../shared/schedule';
import type { UsageReport } from '../../shared/usage';
import type { Env } from '../env';
import type { EffectLedger } from './effects';
import type { IntegrationError } from './errors';
import type { CallBudget } from './http';

// --- Integrations ---------------------------------------------------------------------------------

export interface IntegrationContext {
  env: Env;
  budget: CallBudget;
  now: () => number;
  timeZone: string;
  /** Pass to HttpClient so that rejected credentials show up on the connection. */
  onError: (error: IntegrationError) => Promise<void>;
}

export interface IntegrationDefinition<Client = unknown> {
  /** Stable key stored in the database. Never rename it. */
  id: string;
  name: string;
  description: string;
  credentialFields: CredentialField[];
  setupUrl?: string;
  setupSteps: string[];
  createClient: (credentials: Record<string, string>, ctx: IntegrationContext) => Client;
  /** Read-only check. Reports expected failures in the result instead of throwing. */
  test: (client: Client, ctx: IntegrationContext) => Promise<ConnectionTestResult>;
  /** Optional check with real writes. It must remove everything it creates. */
  diagnostics?: {
    label: string;
    description: string;
    run: (client: Client, ctx: IntegrationContext) => Promise<ConnectionTestResult>;
  };
  /**
   * Optional, read-only: how much of its free limits the account has used. A part that cannot be read becomes a metric
   * with a `problem`. Throw only when nothing can be read.
   */
  usage?: (client: Client, ctx: IntegrationContext) => Promise<UsageReport>;
}

// --- Automations ----------------------------------------------------------------------------------

export interface OpenConnection<Client> {
  client: Client;
  /** Changes when the credentials are replaced. The new ones can belong to another account. */
  credentialsSetAt: number;
}

export interface AutomationContext<Config> {
  automationId: string;
  config: Config;
  timeZone: string;
  now: () => number;
  db: D1Database;
  /** External calls left in this invocation, shared by all clients. */
  budget: CallBudget;
  effects: EffectLedger;
  /** Opens a client for a saved connection. Throws AppError when it is missing or of another integration. */
  connect: <Client>(integration: IntegrationDefinition<Client>, connectionId: string) => Promise<Client>;
  /** Like `connect`, for writes that may have to be looked up later in the same account. */
  open: <Client>(integration: IntegrationDefinition<Client>, connectionId: string) => Promise<OpenConnection<Client>>;
  /** Internal state that is not user configuration. `setState` merges top-level keys; null removes a key. */
  getState: () => Promise<Record<string, unknown>>;
  setState: (patch: Record<string, unknown>) => Promise<void>;
}

export interface RunItemInput {
  /** Stable key, passed to `retryInput` when the user retries failed items. */
  key: string;
  title: string;
  status: RunItemStatus;
  message?: string;
  url?: string;
}

export interface RunContext<Config> extends AutomationContext<Config> {
  run: { id: string; trigger: RunTrigger; input: unknown };
  /** Adds a result to the run history. Record only items worth reading, not everything that was looked at. */
  recordItem: (item: RunItemInput) => Promise<void>;
}

export interface RunOutcome {
  /** One line for the history, e.g. "2 tasks created, 1 failed". */
  summary: string;
  /**
   * Derived from the recorded items when omitted: only failures = failed, some failures = partial, else success.
   * Use 'skipped' when the run decided not to do any work.
   */
  status?: 'success' | 'partial' | 'failed' | 'skipped';
  error?: { code: string; message: string };
  /**
   * Ask for one extra run with the same input.
   * - continue: this run made progress but reached a limit; go on in a minute.
   * - verify: something has to be checked later, not before `notBefore`. Repeated checks back off and finally stop
   *   until the next regular run.
   * The platform itself schedules a follow-up when a run is interrupted or throws a temporary IntegrationError.
   */
  followUp?: { kind: 'continue' } | { kind: 'verify'; notBefore: number };
}

export interface AutomationAction<Config> {
  input: z.ZodType;
  handler: (ctx: AutomationContext<Config>, input: never) => Promise<unknown>;
}

export interface AutomationDefinition<Config = unknown> {
  /** Stable key stored in the database, also used as the automation id. Never rename it. */
  type: string;
  name: string;
  description: string;
  configSchema: z.ZodType<Config>;
  /**
   * Increase it together with a new `migrateConfig` step when older stored values would be misread. After somebody has
   * saved in the new form, an older version of the app refuses it. See docs/data-model.md before changing it.
   */
  configVersion: number;
  /**
   * Upgrades configuration written by any older version. It runs on every read until the user saves, and for old export
   * files, so it must have no side effects, keep all user data, and never lose a step.
   */
  migrateConfig: (config: unknown, fromVersion: number) => unknown;
  defaultConfig: Config;
  defaultSchedule: Schedule;
  /** Connections used by this configuration; protects them from accidental removal. */
  connectionIds: (config: Config) => string[];
  /** What is still missing before the automation can run. Local checks only: this runs on every page load. */
  readiness: (config: Config) => ReadinessIssue[];
  /** Called before the automation is enabled, and after the configuration of an enabled one was changed. */
  onActivate?: (ctx: AutomationContext<Config>) => Promise<void>;
  /** Validates the optional `input` of a manual run. Without it, runs accept no input. */
  runInput?: z.ZodType;
  /**
   * Input for retrying a finished run. `failedKeys` is empty when the run failed before handling any item. Return
   * undefined for a normal run without input. Defaults to the original input.
   */
  retryInput?: (original: unknown, failedKeys: string[]) => unknown;
  /**
   * Throwing marks the run as failed. The platform may repeat a run after a crash, a retry or a missed schedule, so:
   * first settle earlier unclear writes with ctx.effects.verifyUnresolved, then decide what to do, and make every
   * external write through ctx.effects.executeOnce.
   */
  run: (ctx: RunContext<Config>) => Promise<RunOutcome>;
  /** Extra endpoints for the configuration page: POST /api/automations/:id/actions/:name */
  actions: Record<string, AutomationAction<Config>>;
  /** Module-owned user data for export and import. Import merges and never deletes. */
  exportData?: (ctx: AutomationContext<Config>) => Promise<unknown>;
  importData?: (
    ctx: AutomationContext<Config>,
    data: unknown,
    options: { dryRun: boolean },
  ) => Promise<{ changes: string[]; warnings: string[] }>;
}

// --- MCP servers ----------------------------------------------------------------------------------

/** The subset of JSON Schema that src/worker/mcp/validate.ts checks. */
export interface JsonSchema {
  type?: JsonType | JsonType[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: (string | number | boolean)[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  additionalProperties?: boolean | JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
}
type JsonType = 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'null';

export interface McpToolResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpTool<Context> {
  /** Starts with the id of the server, except for names that AI apps prescribe. */
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema & { type: 'object' };
  annotations: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  /** Can change something. Such a tool is hidden from apps that may only read. */
  write: boolean;
  /**
   * One call of the AI app. It never repeats a write on its own, unless the first one was certainly not applied. When a
   * write has an unclear outcome, or only some of several writes worked, the error has to say so.
   */
  handler: (args: any, ctx: Context) => Promise<McpToolResult>;
}

export interface McpCall {
  env: Env;
  /** Work that has to finish even when the app disconnects. */
  background: Pick<ExecutionContext, 'waitUntil'>;
  /** Address of this app, for links in messages. */
  origin: string;
}

export interface McpAction {
  input: z.ZodType;
  handler: (call: McpCall, input: never) => Promise<unknown>;
}

export interface McpServerDefinition<Context = unknown> {
  /** Stable key: part of the address, of the permissions and of stored approvals. Never rename it. */
  id: string;
  name: string;
  description: string;
  /** Tells the AI model how to use the tools. */
  instructions: string;
  tools: McpTool<Context>[];
  createContext: (call: McpCall) => Promise<Context>;
  /** Text for the AI model. Return null for an unknown error, which is then logged and reported generically. */
  describeError?: (error: unknown) => string | null;
  /** Extra endpoints for the web page: POST /api/mcp/servers/:id/actions/:name */
  actions: Record<string, McpAction>;
  /** Hourly, small and safe to repeat. */
  maintain?: (call: Omit<McpCall, 'origin'>) => Promise<void>;
}

/** Keeps the action input type and its schema in sync. */
export function defineMcpAction<Schema extends z.ZodType>(
  input: Schema,
  handler: (call: McpCall, input: z.infer<Schema>) => Promise<unknown>,
): McpAction {
  return { input, handler: handler as McpAction['handler'] };
}

/** Keeps the action input type and its schema in sync. */
export function defineAction<Config, Schema extends z.ZodType>(
  input: Schema,
  handler: (ctx: AutomationContext<Config>, input: z.infer<Schema>) => Promise<unknown>,
): AutomationAction<Config> {
  return { input, handler: handler as AutomationAction<Config>['handler'] };
}
