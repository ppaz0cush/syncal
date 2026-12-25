-- Core platform schema.
-- Times are epoch milliseconds (UTC). Calendar dates are 'YYYY-MM-DD' in the app time zone.
-- Allowed values of status-like columns are validated in TypeScript, not with CHECK: SQLite can only change a CHECK by
-- rebuilding the table, which is too risky for tables holding permanent records.

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- password_hash is self-describing (algorithm and parameters are part of the value).
CREATE TABLE auth_credential (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Only the SHA-256 of the cookie token is stored. "id" is the public id used by the UI.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

-- credentials_enc is an AES-GCM envelope bound to the connection id.
CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  integration TEXT NOT NULL,
  name TEXT NOT NULL,
  credentials_enc TEXT NOT NULL,
  account_label TEXT,
  status TEXT NOT NULL DEFAULT 'untested',
  status_message TEXT,
  last_checked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (integration, name)
);

-- One row per automation type, with id = type. The id is stored in runs, effects and exports, so it never changes.
-- schedule, config and state are JSON. "config" is owned by the automation module and versioned by
-- config_version. "state" is internal automation state, not user configuration.
-- follow_up_* describe one extra run that finishes or verifies the work of an earlier run.
CREATE TABLE automations (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  schedule TEXT NOT NULL,
  config TEXT NOT NULL,
  config_version INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT '{}',
  next_run_at INTEGER,
  follow_up_at INTEGER,
  follow_up_input TEXT,
  follow_up_attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- error_message is always sanitised; raw upstream text is never stored.
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  input TEXT,
  retry_of TEXT,
  summary TEXT,
  counts TEXT,
  error_code TEXT,
  error_message TEXT,
  scheduled_for INTEGER,
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX idx_runs_queued_at ON runs(queued_at DESC, id DESC);
CREATE INDEX idx_runs_automation ON runs(automation_id, queued_at DESC, id DESC);
-- The database itself guarantees at most one queued and one running run per automation.
CREATE UNIQUE INDEX idx_runs_one_queued ON runs(automation_id) WHERE status = 'queued';
CREATE UNIQUE INDEX idx_runs_one_running ON runs(automation_id) WHERE status = 'running';

CREATE TABLE run_items (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  message TEXT,
  url TEXT,
  PRIMARY KEY (run_id, seq)
);

-- Permanent record of external side effects: the source of truth for duplicate prevention.
-- NEVER prune this table. Deleting rows can make completed operations run again.
-- state: claimed | done | failed | uncertain (see src/worker/platform/effects.ts).
-- request: JSON describing what was attempted, so that an unclear outcome can be verified later.
CREATE TABLE effects (
  automation_id TEXT NOT NULL,
  key TEXT NOT NULL,
  state TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  verify_attempts INTEGER NOT NULL DEFAULT 0,
  request TEXT,
  result TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (automation_id, key)
);
