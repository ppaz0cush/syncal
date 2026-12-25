import type { Env } from '../env';
import type { Automation } from './automations';
import { openClient } from './connections';
import type { AutomationContext } from './definitions';
import { EffectLedger } from './effects';
import { CallBudget } from './http';
import { parseJson } from './validation';

/** Everything an automation can use. Create one per run or action: the call budget belongs to one invocation. */
export function createContext(
  env: Env,
  { row: { id } }: Automation,
  config: any,
  timeZone: string,
): AutomationContext<any> {
  const db = env.DB;
  const budget = new CallBudget();
  const open: AutomationContext<any>['open'] = (integration, connectionId) =>
    openClient(env, integration, connectionId, { budget, timeZone });
  const readState = async () => {
    const text = await db.prepare('SELECT state FROM automations WHERE id = ?1').bind(id).first<string>('state');
    return text ?? '{}';
  };
  return {
    automationId: id,
    config,
    timeZone,
    now: Date.now,
    db,
    budget,
    effects: new EffectLedger(db, id),
    connect: async (integration, connectionId) => (await open(integration, connectionId)).client,
    open,
    getState: async () => (parseJson(await readState()) ?? {}) as Record<string, unknown>,
    setState: async (patch) => {
      // An action can change the state during a run. Repeat until nobody else has written in between.
      for (;;) {
        const before = await readState();
        const merged = Object.entries({ ...(parseJson(before) as object | undefined), ...patch });
        const after = JSON.stringify(Object.fromEntries(merged.filter(([, value]) => value !== null)));
        const { meta } = await db
          .prepare('UPDATE automations SET state = ?2 WHERE id = ?1 AND state = ?3')
          .bind(id, after, before)
          .run();
        if (meta.changes > 0) return;
      }
    },
  };
}
