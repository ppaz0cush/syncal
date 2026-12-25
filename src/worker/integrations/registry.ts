import type { IntegrationDefinition } from '../platform/definitions';
import { notionIntegration } from './notion';
import { tickTickIntegration } from './ticktick';

/** All integrations, keyed by id. To add one: create a module in this folder and list it here. See docs/extending.md. */
export const integrationRegistry = new Map<string, IntegrationDefinition<any>>();

export function registerIntegration<Client>(definition: IntegrationDefinition<Client>): void {
  integrationRegistry.set(definition.id, definition);
}

registerIntegration(notionIntegration);
registerIntegration(tickTickIntegration);
