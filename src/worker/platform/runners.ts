import { automationRegistry } from '../automations/registry';
import type { Env } from '../env';
import { requireDefinition } from './automations';
import { logUnexpected } from './errors';
import { unwrap, type RpcResult } from './rpc';
import type { AutomationRunner } from './runner';

export function runnerFor(env: Env, automationId: string): DurableObjectStub<AutomationRunner> {
  requireDefinition(automationId);
  return env.RUNNER.getByName(automationId);
}

/** Not the runner of an automation, but an instance that exports and imports the data of all of them. */
export function transferRunner(env: Env): DurableObjectStub<AutomationRunner> {
  return env.RUNNER.getByName('data-transfer');
}

/** A runner that fails does not keep the others from being updated. */
export async function updateRunners(env: Env, method: 'sync' | 'reschedule'): Promise<void> {
  await Promise.all(
    [...automationRegistry.keys()].map(async (id) => {
      try {
        const result: RpcResult<null> = await env.RUNNER.getByName(id)[method]();
        unwrap(result);
      } catch (error) {
        logUnexpected(`${id}.${method}`, error);
      }
    }),
  );
}
