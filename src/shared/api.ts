/**
 * HTTP contract between the web app and the Worker. Both sides import from here.
 *
 * Conventions
 * - All endpoints live under /api, speak JSON, and require a session unless marked (public).
 * - State-changing requests need `Content-Type: application/json` and a same-origin `Origin` header.
 * - Errors use ApiErrorBody with a stable `code`; `message` is safe to show to the user.
 * - Times are epoch milliseconds. Secrets are never returned.
 *
 * Auth
 *   GET    /api/health (public)                 -> HealthInfo
 *   GET    /api/auth/state (public)             -> AuthState
 *   POST   /api/auth/setup (public)  SetupInput -> AuthState     first run only, needs SETUP_TOKEN
 *   POST   /api/auth/login (public)  LoginInput -> AuthState
 *   POST   /api/auth/logout                     -> AuthState
 *   POST   /api/auth/password  ChangePasswordInput -> OkResult   signs out all other sessions and apps
 *   GET    /api/auth/sessions                   -> { sessions: SessionInfo[] }
 *   DELETE /api/auth/sessions/:id               -> OkResult
 *   POST   /api/auth/sessions/revoke-others     -> OkResult
 * Automations
 *   GET    /api/automations                     -> { automations: AutomationSummary[] }
 *   GET    /api/automations/:id                 -> AutomationDetail
 *   PUT    /api/automations/:id/config   { config }   -> AutomationDetail
 *   PUT    /api/automations/:id/schedule { schedule } -> AutomationDetail
 *   POST   /api/automations/:id/enable          -> AutomationDetail   409 not_ready + issues when incomplete
 *   POST   /api/automations/:id/disable         -> AutomationDetail
 *   POST   /api/automations/:id/run      { input? }   -> StartRunResult
 *   POST   /api/automations/:id/actions/:name  (action input) -> action-specific result
 * History
 *   GET    /api/runs?automationId=&status=&from=&to=&cursor=&limit= -> RunPage
 *   GET    /api/runs/:id                        -> RunDetail
 *   POST   /api/runs/:id/retry                  -> StartRunResult
 * Integrations
 *   GET    /api/integrations                    -> { integrations: IntegrationInfo[] }
 *   GET    /api/connections                     -> { connections: ConnectionInfo[] }
 *   POST   /api/connections        CreateConnectionInput -> ConnectionInfo
 *   PATCH  /api/connections/:id    UpdateConnectionInput -> ConnectionInfo
 *   DELETE /api/connections/:id                 -> OkResult          409 connection_in_use
 *   POST   /api/connections/:id/test            -> ConnectionTestResponse
 *   POST   /api/connections/:id/diagnostics     -> ConnectionTestResponse   performs real, self-cleaning writes
 *   GET    /api/connections/:id/usage           -> UsageReport       only integrations with hasUsage; see usage.ts
 * AI apps (their own endpoints, /mcp/:id and /oauth/*, follow MCP and OAuth instead; see docs/mcp.md)
 *   GET    /api/mcp/servers                     -> { servers: McpServerInfo[] }
 *   POST   /api/mcp/servers/:id/actions/:name  (action input) -> action-specific result
 *   GET    /api/mcp/apps                        -> { apps: ConnectedApp[] }
 *   DELETE /api/mcp/apps/:id                    -> OkResult
 *   POST   /api/mcp/apps/disconnect             -> OkResult          disconnects every app
 *   POST   /api/mcp/authorize/preview  AuthorizationRequest -> AuthorizationPreview
 *   POST   /api/mcp/authorize/decide   DecideAuthorizationInput -> AuthorizationAnswer
 * Settings and data
 *   GET    /api/settings                        -> AppSettings
 *   PUT    /api/settings           Partial<AppSettings> -> AppSettings
 *   GET    /api/export                          -> ExportFile
 *   POST   /api/import             ImportInput  -> ImportReport
 *
 * Error codes the web app reacts to (HTTP status in brackets)
 *   unauthenticated (401)       no valid session; show the login page
 *   invalid_input (400)         details: { path: string; message: string }[]
 *   not_found (404)
 *   invalid_password, invalid_setup_token, forbidden_origin (403)
 *   too_many_attempts (429)     details: { retryAfterSeconds: number }
 *   already_configured (409)    the first-run password exists already
 *   not_ready (409)             details: ReadinessIssue[]. Running, enabling, or saving an incomplete configuration
 *                               while the automation is enabled
 *   config_newer (409)          the stored configuration was written by a newer app version; it is never overwritten
 *   run_in_progress (409)       a run with specific input was requested while another run is queued or running
 *   connection_in_use (409)     details: { automations: { automationId: string; name: string }[] }
 *   name_taken (409)            another connection of the same integration has this name
 *   unknown_app, invalid_redirect (400)  an authorization request that cannot be answered, not even with a refusal
 *   verification_pending (409)  details: { verifyAfter: number }. An unclear effect cannot be resolved by hand yet
 */
import { z } from 'zod';
import { scheduleSchema, type Schedule } from './schedule';
import { isValidTimeZone } from './time';

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export interface OkResult {
  ok: true;
}

export interface HealthInfo {
  ok: true;
  version: string;
}

// --- Auth -----------------------------------------------------------------------------------------

export interface AuthState {
  /** False until the first-run password has been set. */
  configured: boolean;
  authenticated: boolean;
}

export const PASSWORD_MIN_LENGTH = 9;
export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(200, 'Use at most 200 characters');

export const setupInputSchema = z.object({ setupToken: z.string().min(1).max(200), password: passwordSchema });
export type SetupInput = z.infer<typeof setupInputSchema>;

export const loginInputSchema = z.object({ password: z.string().min(1).max(200) });
export type LoginInput = z.infer<typeof loginInputSchema>;

export const changePasswordInputSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: passwordSchema,
});
export type ChangePasswordInput = z.infer<typeof changePasswordInputSchema>;

export interface SessionInfo {
  id: string;
  current: boolean;
  userAgent: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

// --- Runs -----------------------------------------------------------------------------------------

export const RUN_STATUSES = ['queued', 'running', 'success', 'partial', 'failed', 'skipped'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export type RunTrigger = 'schedule' | 'manual' | 'retry' | 'follow_up';
export type RunItemStatus = 'success' | 'failed' | 'skipped';

export interface RunCounts {
  succeeded: number;
  failed: number;
  skipped: number;
}

export interface RunInfo {
  id: string;
  automationId: string;
  trigger: RunTrigger;
  status: RunStatus;
  summary: string | null;
  counts: RunCounts | null;
  error: { code: string; message: string } | null;
  retryOf: string | null;
  /** True for finished runs that failed or partially failed. */
  retryable: boolean;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface RunItem {
  key: string;
  title: string;
  status: RunItemStatus;
  message: string | null;
  url: string | null;
}

export interface RunDetail {
  run: RunInfo;
  items: RunItem[];
}

export interface RunPage {
  runs: RunInfo[];
  nextCursor: string | null;
}

export const runQuerySchema = z.object({
  automationId: z.string().max(100).optional(),
  status: z.enum(RUN_STATUSES).optional(),
  /** Inclusive lower and exclusive upper bound on queuedAt. */
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type RunQuery = z.input<typeof runQuerySchema>;

export interface StartRunResult {
  run: RunInfo;
  /** False when a run was already queued or running and that run is returned instead. */
  created: boolean;
}

// --- Automations ----------------------------------------------------------------------------------

/** Something the user must fix before the automation can run. */
export interface ReadinessIssue {
  code: string;
  message: string;
}

export interface AutomationSummary {
  /** Equal to `type`: there is one automation per type. */
  id: string;
  type: string;
  name: string;
  description: string;
  enabled: boolean;
  schedule: Schedule;
  /** Next scheduled run; null when disabled or manual only. */
  nextRunAt: number | null;
  /** One extra run that finishes or verifies the work of an earlier run. */
  followUpAt: number | null;
  /** Finished, running or queued run with the latest queuedAt. */
  lastRun: RunInfo | null;
  issues: ReadinessIssue[];
}

export interface AutomationDetail extends AutomationSummary {
  /** Automation-specific; validated by the schema in src/shared/automations/<type>. */
  config: unknown;
  updatedAt: number;
}

export const updateConfigInputSchema = z.object({ config: z.unknown() });
export const updateScheduleInputSchema = z.object({ schedule: scheduleSchema });
export const startRunInputSchema = z.object({ input: z.unknown().optional() });

// --- Integrations ---------------------------------------------------------------------------------

export interface CredentialField {
  key: string;
  label: string;
  help?: string;
  placeholder?: string;
}

export interface IntegrationInfo {
  id: string;
  name: string;
  description: string;
  /** Every credential field is treated as a secret. */
  credentialFields: CredentialField[];
  setupUrl?: string;
  /** Short plain-text steps for obtaining the credentials. */
  setupSteps: string[];
  /** Optional deeper check that performs real, self-cleaning writes in the external account. */
  diagnostics: { label: string; description: string } | null;
  /** Its connections can report the usage of their account, shown on the page Usage. */
  hasUsage: boolean;
}

export type ConnectionStatus = 'untested' | 'ok' | 'auth_error' | 'permission_error' | 'error';

export interface ConnectionInfo {
  id: string;
  integration: string;
  name: string;
  accountLabel: string | null;
  status: ConnectionStatus;
  statusMessage: string | null;
  lastCheckedAt: number | null;
  createdAt: number;
  updatedAt: number;
  usedBy: { automationId: string; name: string }[];
}

const credentialsSchema = z.record(z.string().max(50), z.string().trim().min(1).max(4000));
const connectionNameSchema = z.string().trim().min(1, 'Enter a name').max(80);

export const createConnectionInputSchema = z.object({
  integration: z.string().min(1).max(50),
  name: connectionNameSchema,
  credentials: credentialsSchema,
});
export type CreateConnectionInput = z.infer<typeof createConnectionInputSchema>;

export const updateConnectionInputSchema = z.object({
  name: connectionNameSchema.optional(),
  /** Replaces all credentials when present. */
  credentials: credentialsSchema.optional(),
});
export type UpdateConnectionInput = z.infer<typeof updateConnectionInputSchema>;

export interface ConnectionCheck {
  label: string;
  ok: boolean;
  detail?: string;
}

export interface ConnectionTestResult {
  status: Exclude<ConnectionStatus, 'untested'>;
  message: string;
  accountLabel?: string;
  checks: ConnectionCheck[];
}

export interface ConnectionTestResponse {
  connection: ConnectionInfo;
  result: ConnectionTestResult;
}

// --- Settings, export, import ---------------------------------------------------------------------

export const appSettingsSchema = z.object({
  timeZone: z.string().max(100).refine(isValidTimeZone, 'Unknown time zone'),
  retentionDays: z.int().min(1).max(3650),
});
export type AppSettings = z.infer<typeof appSettingsSchema>;
export const DEFAULT_SETTINGS: AppSettings = { timeZone: 'Asia/Ho_Chi_Minh', retentionDays: 90 };

export const EXPORT_FORMAT = 'syncal-export';
export const EXPORT_VERSION = 1;

/** Milliseconds since 1970, up to the last one that a Date can hold. */
const instantSchema = z.int().min(0).max(8.64e15);

/** User-managed data without secrets. Unknown keys must be ignored so newer files stay readable. */
export const exportFileSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  version: z.int().min(1),
  exportedAt: instantSchema,
  settings: appSettingsSchema.partial(),
  /** Names only, so a restored instance can tell which credentials to re-enter. */
  connections: z.array(z.object({ id: z.string(), integration: z.string(), name: z.string() })),
  automations: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      schedule: scheduleSchema,
      config: z.unknown(),
      configVersion: z.int().min(1),
      /** Module-owned data such as per-item overrides. */
      data: z.unknown().optional(),
      /** Effect ledger. Restoring it prevents finished or unclear operations from running again. */
      effects: z.array(
        z.object({
          key: z.string().min(1).max(500),
          state: z.enum(['done', 'uncertain']),
          request: z.unknown(),
          result: z.unknown(),
          at: instantSchema,
        }),
      ),
    }),
  ),
});
export type ExportFile = z.infer<typeof exportFileSchema>;

export const importInputSchema = z.object({ file: exportFileSchema, dryRun: z.boolean() });
export type ImportInput = z.infer<typeof importInputSchema>;

/** Imports merge: they never delete data, never enable automations and never contain secrets. */
export interface ImportReport {
  dryRun: boolean;
  changes: string[];
  warnings: string[];
}

// --- AI apps --------------------------------------------------------------------------------------

export interface McpServerInfo {
  id: string;
  name: string;
  description: string;
  /** What the user enters in an AI app. */
  url: string;
  readTools: number;
  writeTools: number;
}

export interface ConnectedApp {
  id: string;
  /** Chosen by the app itself. */
  name: string | null;
  /** Host of a website, or the scheme of a desktop app such as "cursor:". */
  host: string;
  access: { serverId: string; name: string; write: boolean }[];
  connectedAt: number;
  lastUsedAt: number | null;
}

const parameter = z.string().max(4000).optional();

/** The parameters with which an app opens /oauth/authorize, unchanged. */
export const authorizationRequestSchema = z.object({
  client_id: parameter,
  redirect_uri: parameter,
  response_type: parameter,
  code_challenge: parameter,
  code_challenge_method: parameter,
  scope: parameter,
  state: parameter,
  resource: parameter,
});
export type AuthorizationRequest = z.infer<typeof authorizationRequestSchema>;

export interface AuthorizationAnswer {
  /** Address of the app. Open it to finish. */
  redirectTo: string;
}

interface AskingApp {
  name: string | null;
  /** Proven origin of the app. null: the app only says who it is. */
  verifiedHost: string | null;
  /** Where the answer goes: host of a website, or the scheme of a desktop app such as "cursor:". */
  redirectHost: string;
}

export type AuthorizationPreview =
  | {
      kind: 'question';
      app: AskingApp;
      server: { id: string; name: string; description: string };
      /** The app also wants to change things. */
      write: boolean;
    }
  | ({ kind: 'refused'; app: AskingApp; message: string } & AuthorizationAnswer);

export const decideAuthorizationInputSchema = z.object({
  request: authorizationRequestSchema,
  allow: z.boolean(),
  allowWrite: z.boolean(),
});
export type DecideAuthorizationInput = z.infer<typeof decideAuthorizationInputSchema>;
