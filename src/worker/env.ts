import type { AuthGuard, AutomationRunner } from './index';

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      ASSETS: Fetcher;
      RUNNER: DurableObjectNamespace<AutomationRunner>;
      AUTH_GUARD: DurableObjectNamespace<AuthGuard>;
      /** Limits requests without a valid sign-in to the addresses for AI apps, per network and Cloudflare location. */
      APP_LIMIT: RateLimit;
      /** The same for registering an app, which writes to the database. */
      REGISTRATION_LIMIT: RateLimit;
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
      LARK_API_BASE?: string;
    }
  }
}

export type Env = Cloudflare.Env;
