import { app } from './api/app';
import type { Env } from './env';
import { runMaintenance } from './platform/maintenance';

export { AuthGuard } from './platform/auth-guard';
export { AutomationRunner } from './platform/runner';

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api' || pathname.startsWith('/api/')) return app.fetch(request, env, ctx);
    return env.ASSETS.fetch(request);
  },
  async scheduled(_controller, env) {
    await runMaintenance(env);
  },
} satisfies ExportedHandler<Env>;
