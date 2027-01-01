import type {
  ApiErrorBody,
  AppSettings,
  AuthorizationAnswer,
  AuthorizationPreview,
  AuthorizationRequest,
  AuthState,
  AutomationDetail,
  AutomationSummary,
  ChangePasswordInput,
  ConnectedApp,
  ConnectionInfo,
  ConnectionTestResponse,
  CreateConnectionInput,
  DecideAuthorizationInput,
  ExportFile,
  ImportInput,
  ImportReport,
  IntegrationInfo,
  LoginInput,
  McpServerInfo,
  OkResult,
  ReadinessIssue,
  RunDetail,
  RunPage,
  RunQuery,
  SessionInfo,
  SetupInput,
  StartRunResult,
  UpdateConnectionInput,
} from '../../shared/api';
import type { Schedule } from '../../shared/schedule';
import type { UsageReport } from '../../shared/usage';

/** Any failed request. `message` can always be shown to the user. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

async function request<T>(method: Method, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`/api${path}`, {
      method,
      signal: signal ?? null,
      headers: { Accept: 'application/json', ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    text = await response.text();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError(0, 'network', 'syncal could not be reached. Check your internet connection and try again.');
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ApiError(
      response.status,
      'bad_response',
      `The server returned an unreadable answer (HTTP ${response.status}). Wait a moment and try again.`,
    );
  }
  if (!response.ok) {
    const error = (data as Partial<ApiErrorBody> | null)?.error;
    throw new ApiError(
      response.status,
      error?.code ?? 'bad_response',
      error?.message ?? `The request failed (HTTP ${response.status}). Wait a moment and try again.`,
      error?.details,
    );
  }
  return data as T;
}

const id = encodeURIComponent;

export const api = {
  authState: (signal?: AbortSignal) => request<AuthState>('GET', '/auth/state', undefined, signal),
  setup: (input: SetupInput) => request<AuthState>('POST', '/auth/setup', input),
  login: (input: LoginInput) => request<AuthState>('POST', '/auth/login', input),
  logout: () => request<AuthState>('POST', '/auth/logout', {}),
  changePassword: (input: ChangePasswordInput) => request<OkResult>('POST', '/auth/password', input),
  sessions: (signal?: AbortSignal) => request<{ sessions: SessionInfo[] }>('GET', '/auth/sessions', undefined, signal),
  revokeSession: (sessionId: string) => request<OkResult>('DELETE', `/auth/sessions/${id(sessionId)}`),
  revokeOtherSessions: () => request<OkResult>('POST', '/auth/sessions/revoke-others', {}),

  automations: (signal?: AbortSignal) =>
    request<{ automations: AutomationSummary[] }>('GET', '/automations', undefined, signal),
  automation: (automationId: string, signal?: AbortSignal) =>
    request<AutomationDetail>('GET', `/automations/${id(automationId)}`, undefined, signal),
  saveConfig: (automationId: string, config: unknown) =>
    request<AutomationDetail>('PUT', `/automations/${id(automationId)}/config`, { config }),
  saveSchedule: (automationId: string, schedule: Schedule) =>
    request<AutomationDetail>('PUT', `/automations/${id(automationId)}/schedule`, { schedule }),
  setEnabled: (automationId: string, enabled: boolean) =>
    request<AutomationDetail>('POST', `/automations/${id(automationId)}/${enabled ? 'enable' : 'disable'}`, {}),
  startRun: (automationId: string, input?: unknown) =>
    request<StartRunResult>('POST', `/automations/${id(automationId)}/run`, input === undefined ? {} : { input }),
  /** Automation-specific endpoint. Its input and result types are defined in src/shared/automations/<type>.ts. */
  action: <Result>(automationId: string, name: string, input: unknown, signal?: AbortSignal) =>
    request<Result>('POST', `/automations/${id(automationId)}/actions/${id(name)}`, input, signal),

  runs: (query: RunQuery, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    return request<RunPage>('GET', `/runs?${params}`, undefined, signal);
  },
  run: (runId: string, signal?: AbortSignal) => request<RunDetail>('GET', `/runs/${id(runId)}`, undefined, signal),
  retryRun: (runId: string) => request<StartRunResult>('POST', `/runs/${id(runId)}/retry`, {}),

  integrations: (signal?: AbortSignal) =>
    request<{ integrations: IntegrationInfo[] }>('GET', '/integrations', undefined, signal),
  connections: (signal?: AbortSignal) =>
    request<{ connections: ConnectionInfo[] }>('GET', '/connections', undefined, signal),
  createConnection: (input: CreateConnectionInput) => request<ConnectionInfo>('POST', '/connections', input),
  updateConnection: (connectionId: string, input: UpdateConnectionInput) =>
    request<ConnectionInfo>('PATCH', `/connections/${id(connectionId)}`, input),
  deleteConnection: (connectionId: string) => request<OkResult>('DELETE', `/connections/${id(connectionId)}`),
  testConnection: (connectionId: string) =>
    request<ConnectionTestResponse>('POST', `/connections/${id(connectionId)}/test`, {}),
  runDiagnostics: (connectionId: string) =>
    request<ConnectionTestResponse>('POST', `/connections/${id(connectionId)}/diagnostics`, {}),
  usage: (connectionId: string, signal?: AbortSignal) =>
    request<UsageReport>('GET', `/connections/${id(connectionId)}/usage`, undefined, signal),

  mcpServers: (signal?: AbortSignal) =>
    request<{ servers: McpServerInfo[] }>('GET', '/mcp/servers', undefined, signal),
  /** Endpoint of one MCP server. Its input and result types are defined in src/shared/mcp/<id>.ts. */
  mcpAction: <Result>(serverId: string, name: string, input: unknown, signal?: AbortSignal) =>
    request<Result>('POST', `/mcp/servers/${id(serverId)}/actions/${id(name)}`, input, signal),
  apps: (signal?: AbortSignal) => request<{ apps: ConnectedApp[] }>('GET', '/mcp/apps', undefined, signal),
  disconnectApp: (appId: string) => request<OkResult>('DELETE', `/mcp/apps/${id(appId)}`),
  disconnectAllApps: () => request<OkResult>('POST', '/mcp/apps/disconnect', {}),
  previewAuthorization: (input: AuthorizationRequest, signal?: AbortSignal) =>
    request<AuthorizationPreview>('POST', '/mcp/authorize/preview', input, signal),
  decideAuthorization: (input: DecideAuthorizationInput) =>
    request<AuthorizationAnswer>('POST', '/mcp/authorize/decide', input),

  settings: (signal?: AbortSignal) => request<AppSettings>('GET', '/settings', undefined, signal),
  saveSettings: (settings: Partial<AppSettings>) => request<AppSettings>('PUT', '/settings', settings),
  exportData: () => request<ExportFile>('GET', '/export'),
  importData: (input: ImportInput) => request<ImportReport>('POST', '/import', input),
};

// --- Reading error details -------------------------------------------------------------------------

function details(error: unknown, code: string): unknown {
  return error instanceof ApiError && error.code === code ? error.details : undefined;
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof ApiError && error.code === code;
}

export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : 'Something went wrong in this page. Reload it and try again.';
}

export function retryAfterSeconds(error: unknown): number | null {
  const value = (details(error, 'too_many_attempts') as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
  return typeof value === 'number' ? value : null;
}

function readinessIssues(error: unknown): ReadinessIssue[] {
  const value = details(error, 'not_ready');
  return Array.isArray(value) ? (value as ReadinessIssue[]) : [];
}

export function dependentAutomations(error: unknown): { automationId: string; name: string }[] {
  const value = (details(error, 'connection_in_use') as { automations?: unknown } | undefined)?.automations;
  return Array.isArray(value) ? (value as { automationId: string; name: string }[]) : [];
}

export function verifyAfter(error: unknown): number | null {
  const value = (details(error, 'verification_pending') as { verifyAfter?: unknown } | undefined)?.verifyAfter;
  return typeof value === 'number' ? value : null;
}

/** Messages of an invalid_input error for one field, matched by the end of its path. */
export function fieldError(error: unknown, field: string): string | undefined {
  const value = details(error, 'invalid_input');
  if (!Array.isArray(value)) return undefined;
  return (value as { path: string; message: string }[]).find(
    (item) => item.path === field || item.path.endsWith(`.${field}`),
  )?.message;
}

/** All details of an error as readable lines, for places without a field to attach them to. */
export function errorLines(error: unknown): string[] {
  const issues = readinessIssues(error);
  if (issues.length > 0) return issues.map((issue) => issue.message);
  const invalid = details(error, 'invalid_input');
  if (Array.isArray(invalid)) {
    return (invalid as { path: string; message: string }[]).map((item) =>
      item.path ? `${item.path}: ${item.message}` : item.message,
    );
  }
  return [];
}
