import type { AuthGuard, AutomationRunner } from './index';

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      ASSETS: Fetcher;
      RUNNER: DurableObjectNamespace<AutomationRunner>;
      AUTH_GUARD: DurableObjectNamespace<AuthGuard>;
      /** Secret: 32 random bytes, base64. Encrypts connection credentials. */
      ENCRYPTION_KEY: string;
      /** Secret, only during key rotation: the previous ENCRYPTION_KEY, used for decryption. */
      ENCRYPTION_KEY_PREVIOUS?: string;
      /** Secret: required once to set the first password. */
      SETUP_TOKEN?: string;
      /** Local development and tests only: override integration base URLs. */
      NOTION_API_BASE?: string;
      TICKTICK_API_BASE?: string;
      CLOUDFLARE_API_BASE?: string;
    }
  }
}

export type Env = Cloudflare.Env;
