-- Access for AI apps (OAuth) and the Lark account behind the MCP server "lark". See docs/mcp.md.
-- Times are epoch milliseconds (UTC). Tokens, codes and client secrets are stored as SHA-256 only.

-- Apps that may ask for access. kind: registered (by the app itself) | document (the id is the URL of its metadata).
-- source_hash limits registrations from one network. authorized_at stays null until the user has allowed the app once.
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  secret_hash TEXT,
  auth_method TEXT NOT NULL,
  name TEXT,
  uri TEXT,
  redirect_uris TEXT NOT NULL,
  source_hash TEXT,
  metadata_expires_at INTEGER,
  authorized_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_oauth_clients_created ON oauth_clients(created_at);

-- server_id is the id of the McpServerDefinition. Access to one server is never access to another.
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- One row per approval. Deleting it, together with its tokens, ends the access. redirect_host is where the answer went.
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  redirect_host TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX idx_oauth_grants_client ON oauth_grants(client_id);

-- kind: access | refresh. rotated_at is set when a refresh token was exchanged for a new one. Such a row stays as long as
-- its grant, because using the token again means that somebody has copied it.
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  rotated_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_oauth_tokens_grant ON oauth_tokens(grant_id, expires_at);
CREATE INDEX idx_oauth_tokens_expires ON oauth_tokens(kind, expires_at);

-- The only Lark account. status: disconnected | app_only | connected | reauth_required.
-- *_enc are envelopes of platform/vault.ts. tokens_enc holds the access token and the refresh token, which Lark accepts
-- only once. generation changes with every authorization, so that a late refresh cannot overwrite newer tokens.
CREATE TABLE lark_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL,
  status TEXT NOT NULL,
  brand TEXT NOT NULL,
  app_id TEXT,
  app_secret_enc TEXT,
  tokens_enc TEXT,
  access_expires_at INTEGER,
  refresh_expires_at INTEGER,
  bot_token_enc TEXT,
  bot_token_expires_at INTEGER,
  open_id TEXT,
  user_name TEXT,
  email TEXT,
  avatar_url TEXT,
  tenant_key TEXT,
  scope TEXT,
  authorized_at INTEGER,
  last_refresh_at INTEGER,
  last_error TEXT,
  lease_id TEXT,
  lease_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- The confirmation in Lark that is in progress. kind: register (creates the Lark app) | authorize.
CREATE TABLE lark_flow (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  flow_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  generation INTEGER NOT NULL,
  brand TEXT NOT NULL,
  poll_brand TEXT NOT NULL,
  switched INTEGER NOT NULL DEFAULT 0,
  device_code_enc TEXT NOT NULL,
  user_code TEXT,
  verification_url TEXT NOT NULL,
  interval_ms INTEGER NOT NULL,
  next_poll_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  request TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
