import { app } from './api/app';
import type { Env } from './env';
import { handleApps } from './mcp/router';
import { registerModules } from './modules';
import { runMaintenance } from './platform/maintenance';

export { AuthGuard } from './platform/auth-guard';
export { AutomationRunner } from './platform/runner';

registerModules();

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api' || pathname.startsWith('/api/')) return app.fetch(request, env, ctx);
    return (await handleApps(request, env, ctx)) ?? env.ASSETS.fetch(request);
  },
  async scheduled(_controller, env, ctx) {
    await runMaintenance(env, ctx);
  },
} satisfies ExportedHandler<Env>;
