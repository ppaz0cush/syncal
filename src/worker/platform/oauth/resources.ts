/** Which MCP server an app asks for, and what it may do there. */
import type { McpServerDefinition } from '../definitions';
import { mcpServerRegistry } from '../registry';
import { OAuthError } from './errors';

const readScope = (serverId: string): string => `${serverId}.read`;
const writeScope = (serverId: string): string => `${serverId}.write`;
export const scopesOf = (serverId: string): string[] => [readScope(serverId), writeScope(serverId)];

/** Some apps ask for it to get a refresh token. Here every app gets one. */
export const OFFLINE_SCOPE = 'offline_access';

/** The address of a server is also its name in OAuth (RFC 8707). */
export const resourceOf = (origin: string, serverId: string): string => `${origin}/mcp/${serverId}`;

const words = (text: string | null): string[] => (text ?? '').split(/\s+/).filter(Boolean);

/**
 * Apps should name the server with `resource`. For one that does not, or names only the origin, the requested permissions
 * tell, or there is just one server.
 */
export function findServer(origin: string, resource: string | null, scope: string | null): McpServerDefinition {
  const servers = [...mcpServerRegistry.values()];
  const named = (resource ?? '').replace(/\/+$/, '');
  if (named !== '' && named !== origin) {
    const server = servers.find(({ id }) => resourceOf(origin, id) === named);
    if (server) return server;
    throw new OAuthError('invalid_target', 'This address is not an MCP server of this app');
  }
  const requested = words(scope);
  const matching = servers.filter(({ id }) => scopesOf(id).some((one) => requested.includes(one)));
  const candidates = matching.length > 0 ? matching : servers;
  if (candidates.length === 1) return candidates[0]!;
  throw new OAuthError('invalid_target', 'Name the MCP server with the parameter "resource"');
}

/** Ignores what this server does not have, such as permissions of the others. Asking for nothing means everything. */
export function requestedAccess(serverId: string, scope: string | null): { write: boolean; offline: boolean } {
  const requested = words(scope);
  const known = scopesOf(serverId).filter((one) => requested.includes(one));
  return {
    write: known.length === 0 || known.includes(writeScope(serverId)),
    offline: requested.includes(OFFLINE_SCOPE),
  };
}

export const grantedScope = (serverId: string, { write, offline }: { write: boolean; offline: boolean }): string =>
  [readScope(serverId), ...(write ? [writeScope(serverId)] : []), ...(offline ? [OFFLINE_SCOPE] : [])].join(' ');

export const mayWrite = (serverId: string, scope: string): boolean => words(scope).includes(writeScope(serverId));
