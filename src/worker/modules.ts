import { notionExpirationReminder } from './automations/notion-expiration-reminder';
import { cloudflareIntegration } from './integrations/cloudflare';
import { notionIntegration } from './integrations/notion';
import { tickTickIntegration } from './integrations/ticktick';
import { larkServer } from './mcp-servers/lark';
import { registerAutomation, registerIntegration, registerMcpServer } from './platform/registry';

/**
 * Every module of the app: one line each. An automation also needs a line in src/web/automations/registry.ts for its
 * page, and an MCP server one in src/web/apps/servers/registry.ts for its account. See docs/extending.md.
 */
export function registerModules(): void {
  registerIntegration(notionIntegration);
  registerIntegration(tickTickIntegration);
  registerIntegration(cloudflareIntegration);

  registerAutomation(notionExpirationReminder);

  registerMcpServer(larkServer);
}
