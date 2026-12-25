import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';

export class AutomationRunner extends DurableObject<Env> {}

export class AuthGuard extends DurableObject<Env> {}

export default {
  async fetch(request) {
    if (new URL(request.url).pathname === '/api/health') return Response.json({ ok: true, version: '1.0.0' });
    return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
