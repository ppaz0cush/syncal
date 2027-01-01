import type { Env } from '../env';
import type { McpCall } from './definitions';
import { reencryptConnections } from './connections';
import { logUnexpected } from './errors';
import { deleteExpiredAccess } from './oauth/tokens';
import { mcpServerRegistry } from './registry';
import { updateRunners } from './runners';
import { pruneRuns } from './runs';
import { deleteExpiredSessions } from './sessions';
import { loadSettings } from './settings';

/** Hourly. Every step is small, repeats safely and does not depend on the others. */
export async function runMaintenance(env: Env, background: McpCall['background']): Promise<void> {
  const steps: Record<string, () => Promise<unknown>> = {
    runners: () => updateRunners(env, 'sync'),
    history: async () => pruneRuns(env.DB, (await loadSettings(env.DB)).retentionDays),
    sessions: () => deleteExpiredSessions(env.DB),
    encryption: () => reencryptConnections(env),
    access: () => deleteExpiredAccess(env.DB),
  };
  for (const { id, maintain } of mcpServerRegistry.values()) {
    if (maintain) steps[id] = () => maintain({ env, background });
  }
  for (const [name, step] of Object.entries(steps)) {
    try {
      await step();
    } catch (error) {
      logUnexpected(`maintenance.${name}`, error);
    }
  }
}
