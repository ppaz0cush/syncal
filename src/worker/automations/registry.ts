import type { AutomationDefinition } from '../platform/definitions';

/**
 * All automations, keyed by type. To add one: create src/worker/automations/<type>/, list it here, and add its
 * configuration page to src/web/automations/registry.ts. See docs/extending.md.
 */
export const automationRegistry = new Map<string, AutomationDefinition<any>>();

export function registerAutomation<Config>(definition: AutomationDefinition<Config>): void {
  automationRegistry.set(definition.type, definition);
}
