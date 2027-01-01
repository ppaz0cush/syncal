import type { AutomationDefinition, IntegrationDefinition, McpServerDefinition } from './definitions';

/** The modules of this app. The platform knows them only from here; src/worker/modules.ts fills it. */
export const automationRegistry = new Map<string, AutomationDefinition<any>>();
export const integrationRegistry = new Map<string, IntegrationDefinition<any>>();
export const mcpServerRegistry = new Map<string, McpServerDefinition<any>>();

export function registerAutomation<Config>(definition: AutomationDefinition<Config>): void {
  automationRegistry.set(definition.type, definition);
}

export function registerIntegration<Client>(definition: IntegrationDefinition<Client>): void {
  integrationRegistry.set(definition.id, definition);
}

export function registerMcpServer<Context>(definition: McpServerDefinition<Context>): void {
  mcpServerRegistry.set(definition.id, definition);
}
