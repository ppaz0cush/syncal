/** What the web page shows about the MCP servers and the apps that use them. */
import type { ConnectedApp, McpServerInfo } from '../../../shared/api';
import type { McpAction, McpServerDefinition } from '../definitions';
import { AppError } from '../errors';
import { mcpServerRegistry } from '../registry';
import { hostOf } from './clients';
import { mayWrite, resourceOf } from './resources';

export const listServers = (origin: string): McpServerInfo[] =>
  [...mcpServerRegistry.values()].map(({ id, name, description, tools }) => ({
    id,
    name,
    description,
    url: resourceOf(origin, id),
    readTools: tools.filter(({ write }) => !write).length,
    writeTools: tools.filter(({ write }) => write).length,
  }));

function requireServer(id: string): McpServerDefinition {
  const server = mcpServerRegistry.get(id);
  if (!server) throw new AppError('not_found', 'This MCP server does not exist.', 404);
  return server;
}

export function requireAction(serverId: string, name: string): McpAction {
  const { actions } = requireServer(serverId);
  if (!Object.hasOwn(actions, name)) throw new AppError('not_found', 'This action does not exist.', 404);
  return actions[name]!;
}

interface AccessRow {
  client_id: string;
  server_id: string;
  scope: string;
  created_at: number;
  last_used_at: number | null;
  kind: string | null;
  name: string | null;
  redirect_uris: string | null;
}

/** Apps with at least one approval that still works, the most recently used first. */
export async function listApps(db: D1Database): Promise<ConnectedApp[]> {
  const { results } = await db
    .prepare(
      `SELECT g.client_id, g.server_id, g.scope, g.created_at, g.last_used_at, c.kind, c.name, c.redirect_uris
       FROM oauth_grants g LEFT JOIN oauth_clients c ON c.id = g.client_id
       WHERE EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = g.id AND t.expires_at > ?1)
       ORDER BY COALESCE(g.last_used_at, g.created_at) DESC LIMIT 200`,
    )
    .bind(Date.now())
    .all<AccessRow>();
  const apps = new Map<string, ConnectedApp>();
  for (const row of results) {
    const app = apps.get(row.client_id) ?? {
      id: row.client_id,
      name: row.name,
      host: hostOfApp(row),
      access: [],
      connectedAt: row.created_at,
      lastUsedAt: null,
    };
    apps.set(row.client_id, app);
    app.connectedAt = Math.min(app.connectedAt, row.created_at);
    app.lastUsedAt = Math.max(app.lastUsedAt ?? 0, row.last_used_at ?? 0) || null;
    const write = mayWrite(row.server_id, row.scope);
    const known = app.access.find(({ serverId }) => serverId === row.server_id);
    if (known) known.write ||= write;
    else
      app.access.push({
        serverId: row.server_id,
        name: mcpServerRegistry.get(row.server_id)?.name ?? row.server_id,
        write,
      });
  }
  return [...apps.values()];
}

function hostOfApp({ client_id: id, kind, redirect_uris: uris }: AccessRow): string | null {
  if (kind === 'document') return hostOf(id);
  const first: unknown = uris === null ? null : JSON.parse(uris)[0];
  return typeof first === 'string' ? hostOf(first) : null;
}
