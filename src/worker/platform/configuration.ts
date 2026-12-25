import type { Env } from '../env';
import { checkConfig, configNewer, configStatement, isNewer, loadAutomation, notReady } from './automations';
import { createContext } from './context';
import { loadSettings } from './settings';
import { parseInput } from './validation';

export async function saveConfig(env: Env, id: string, input: unknown): Promise<void> {
  const automation = await loadAutomation(env, id);
  const { definition } = automation;
  if (isNewer(automation)) throw configNewer();

  const config = parseInput(definition.configSchema, input, 'config');
  const { results } = await env.DB.prepare('SELECT id FROM connections').all<{ id: string }>();
  const issues = checkConfig(definition, config, new Set(results.map((connection) => connection.id)));
  const saved = await configStatement(env.DB, definition, config, issues.length === 0).first<{ enabled: number }>();
  if (!saved) throw issues.length > 0 ? notReady(issues) : configNewer();

  if (saved.enabled) {
    const { timeZone } = await loadSettings(env.DB);
    await definition.onActivate?.(createContext(env, automation, config, timeZone));
  }
}
