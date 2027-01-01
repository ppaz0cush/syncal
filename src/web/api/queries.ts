import {
  infiniteQueryOptions,
  MutationCache,
  QueryCache,
  QueryClient,
  queryOptions,
} from '@tanstack/react-query';
import type { AuthState, AutomationDetail, AutomationSummary, ConnectionInfo, RunInfo, RunQuery } from '../../shared/api';
import { api, ApiError, hasCode } from './client';

/** Whatever request finds out that the session is gone, the login page replaces the current view in place. */
function handleError(error: unknown): void {
  if (hasCode(error, 'unauthenticated')) {
    queryClient.setQueryData<AuthState>(keys.auth, { configured: true, authenticated: false });
  }
}

export const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onError: handleError }),
  mutationCache: new MutationCache({ onError: handleError }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      networkMode: 'always',
      // The Worker already retries external services. Only a lost connection is worth another try from here.
      retry: (count, error) => error instanceof ApiError && error.status === 0 && count < 2,
    },
    mutations: { networkMode: 'always' },
  },
});

export const keys = {
  auth: ['auth'],
  settings: ['settings'],
  sessions: ['sessions'],
  integrations: ['integrations'],
  connections: ['connections'],
  usage: ['usage'],
  mcpServers: ['mcp-servers'],
  /** What the page of one MCP server shows about its account. */
  mcpAccount: (serverId: string) => ['mcp-account', serverId],
  apps: ['apps'],
  automations: ['automations'],
  automation: (id: string) => ['automation', id],
  /** Data owned by the page of one automation. Refreshed after each of its runs. */
  automationData: (id: string) => ['automation-data', id],
  /** What automation pages read from external services to offer choices. Depends on connections, not on runs. */
  lookups: ['automation-lookups'],
  runs: ['runs'],
  run: (id: string) => ['run', id],
} as const;

export const authQuery = queryOptions({
  queryKey: keys.auth,
  queryFn: ({ signal }) => api.authState(signal),
  staleTime: Infinity,
});

export const settingsQuery = queryOptions({
  queryKey: keys.settings,
  queryFn: ({ signal }) => api.settings(signal),
  staleTime: 5 * 60_000,
});

export const sessionsQuery = queryOptions({
  queryKey: keys.sessions,
  queryFn: async ({ signal }) => (await api.sessions(signal)).sessions,
});

export const automationsQuery = queryOptions({
  queryKey: keys.automations,
  queryFn: async ({ signal }) => (await api.automations(signal)).automations,
});

export const automationQuery = (id: string) =>
  queryOptions({ queryKey: keys.automation(id), queryFn: ({ signal }) => api.automation(id, signal) });

export const integrationsQuery = queryOptions({
  queryKey: keys.integrations,
  queryFn: async ({ signal }) => (await api.integrations(signal)).integrations,
  staleTime: Infinity,
});

export const connectionsQuery = queryOptions({
  queryKey: keys.connections,
  queryFn: async ({ signal }) => (await api.connections(signal)).connections,
});

export const mcpServersQuery = queryOptions({
  queryKey: keys.mcpServers,
  queryFn: async ({ signal }) => (await api.mcpServers(signal)).servers,
  staleTime: Infinity,
});

export const appsQuery = queryOptions({
  queryKey: keys.apps,
  queryFn: async ({ signal }) => (await api.apps(signal)).apps,
});

/** One report costs the Worker many external requests, so it is read only when the user wants to see it. */
export const usageQuery = (connectionId: string) =>
  queryOptions({
    queryKey: [...keys.usage, connectionId],
    queryFn: ({ signal }) => api.usage(connectionId, signal),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

export const runsQuery = (query: Omit<RunQuery, 'cursor'>) =>
  infiniteQueryOptions({
    queryKey: [...keys.runs, query],
    queryFn: ({ pageParam, signal }) => api.runs({ ...query, ...(pageParam ? { cursor: pageParam } : {}) }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });

export const runQuery = (id: string) =>
  queryOptions({ queryKey: keys.run(id), queryFn: ({ signal }) => api.run(id, signal) });

/** Stores the answer of a change to one automation and refreshes the overview. */
export function storeAutomation(automation: AutomationDetail): void {
  const queryKey = keys.automation(automation.id);
  queryClient.setQueryData(queryKey, automation);
  // A request that started before the change would bring back the old state.
  if (queryClient.isFetching({ queryKey }) > 0) void queryClient.invalidateQueries({ queryKey });
  void queryClient.invalidateQueries({ queryKey: keys.automations });
}

/** Refreshes everything that depends on which connections exist and whether they work. */
export function refreshConnections(): void {
  for (const queryKey of [
    keys.connections,
    keys.automations,
    ['automation'],
    ['automation-data'],
    keys.lookups,
    keys.usage,
  ]) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

export function storeConnection(connection: ConnectionInfo): void {
  queryClient.setQueryData<ConnectionInfo[]>(keys.connections, (list) => {
    if (!list) return list;
    const known = list.some(({ id }) => id === connection.id);
    return known ? list.map((item) => (item.id === connection.id ? connection : item)) : [...list, connection];
  });
  refreshConnections();
}

/** Shows the progress of a run wherever the latest run of its automation is displayed. */
export function storeRunProgress(run: RunInfo): void {
  const update = <T extends AutomationSummary>(automation: T): T => {
    if (automation.id !== run.automationId) return automation;
    if (automation.lastRun && automation.lastRun.queuedAt > run.queuedAt) return automation;
    return { ...automation, lastRun: run };
  };
  queryClient.setQueryData<AutomationSummary[]>(keys.automations, (list) => list?.map(update));
  queryClient.setQueryData<AutomationDetail>(keys.automation(run.automationId), (item) => item && update(item));
}

export function refreshAfterRun(run: RunInfo): void {
  for (const queryKey of [
    keys.automations,
    keys.automation(run.automationId),
    keys.automationData(run.automationId),
    keys.runs,
    // A run can find out that credentials stopped working.
    keys.connections,
  ]) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

/** Removes everything private from memory and switches to the given state. */
export function resetTo(state: AuthState): void {
  queryClient.setQueryData<AuthState>(keys.auth, state);
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== keys.auth[0] });
}
