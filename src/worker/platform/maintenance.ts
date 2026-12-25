import type { Env } from '../env';
import { reencryptConnections } from './connections';
import { logUnexpected } from './errors';
import { updateRunners } from './runners';
import { pruneRuns } from './runs';
import { deleteExpiredSessions } from './sessions';
import { loadSettings } from './settings';

/** Hourly. Every step is small, repeats safely and does not depend on the others. */
export async function runMaintenance(env: Env): Promise<void> {
  const steps = {
    runners: () => updateRunners(env, 'sync'),
    history: async () => pruneRuns(env.DB, (await loadSettings(env.DB)).retentionDays),
    sessions: () => deleteExpiredSessions(env.DB),
    encryption: () => reencryptConnections(env),
  };
  for (const [name, step] of Object.entries(steps)) {
    try {
      await step();
    } catch (error) {
      logUnexpected(`maintenance.${name}`, error);
    }
  }
}
