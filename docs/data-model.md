# Data model

Read this before you change anything that is stored. The columns are described in `migrations/`, and the shape of each
JSON value is its zod schema. This page says who owns what, and what a change must not break.

Three things carry data from one version of the app to another:

1. **The D1 database.** Every version reads what all earlier versions wrote.
2. **Export files.** People keep them for years. Version 1 must stay importable.
3. **TickTick.** The app finds its own tasks again by their text, see `matchesTask`.

Durable Objects hold only what can be rebuilt: alarms and the counters against password guessing.

## Stored values and their owners

| Value | Owner | Remarks |
| --- | --- | --- |
| `effects.key` | `transferKey` in `src/shared/automations/notion-expiration-reminder.ts` | `<page id>:<expiration date>`, page id without dashes. **Permanent, never changes.** |
| `effects.state`, `error_code` | `platform/effects.ts` | A reset is `failed` with the code `reset`, so that older versions understand it |
| `effects.request`, `effects.result` | `transferRequestSchema`, `TransferResult` in the reminder's `transfers.ts` | Permanent. Only add optional fields. |
| `automations.id`, `automations.type` | `type` of the `AutomationDefinition` | Never renamed. Both columns hold the same value. |
| `automations.config` | `configSchema` of the automation | Versioned by `config_version` |
| `automations.schedule` | `scheduleSchema` in `src/shared/schedule.ts` | |
| `automations.state` | The automation. Reminder: `baseline` in `store.ts`, `requested` and `requestedPages` in `requests.ts` | Not user configuration. Unknown keys are kept. |
| `runs.input`, `automations.follow_up_input` | `runInput` of the automation | A retry can use an input from long ago |
| `ner_overrides` | `overrideSchema`, read in `store.ts` | An unknown `mode` stops the automation on purpose: ignoring it could create unwanted tasks |
| `connections.integration` | `id` of the `IntegrationDefinition` | Never renamed |
| `connections.credentials_enc` | `platform/vault.ts` | Envelope with a version and the fingerprint of its key |
| `connections.credentials_set_at` | `platform/connections.ts` | 0 for connections from before migration 0003 |
| `auth_credential.password_hash` | `platform/password.ts` | Contains its parameters. Weaker hashes are replaced at the next sign-in. |
| `oauth_grants.server_id`, `.scope` | `id` of the `McpServerDefinition`; `platform/oauth/resources.ts` | Never renamed: every connected app would lose its access. Scopes are `<id>.read` and `<id>.write`. |
| `oauth_tokens`, `oauth_codes` | `platform/oauth/tokens.ts` | SHA-256 of values that start with `syncal_at_`, `syncal_rt_` and `syncal_ac_` |
| `lark_account.*_enc` | `integrations/lark/account.ts` | Envelopes of `platform/vault.ts`, bound to the names in `VAULT_IDS` |
| `settings` | `appSettingsSchema` in `src/shared/api.ts` | One row per setting. An unreadable value falls back to its default. |
| Export file | `exportFileSchema` in `src/shared/api.ts`; `data` belongs to the automation | Unknown keys are ignored |

How long each table is kept is listed in [architecture.md](architecture.md#data).

## Changing stored data

| Change | How | After a rollback |
| --- | --- | --- |
| New table or column | A new file in `migrations/` that only adds. A column is nullable or has a default. | The older version ignores it |
| New optional config field | `.default(…)` or `.optional()` in the schema, no new version | The older version works, but **drops the field when somebody saves the configuration there** |
| Any other config change | Increase `configVersion` and add a step to `migrateConfig` | Works until somebody saves in the newer version. After that, the older version stops the automation, says why, and never overwrites the configuration. Only a corrected newer version helps. |
| New field in an effect or in `state` | Optional in the schema. Code must handle its absence forever. | The older version ignores it |
| New override `mode` | Release a version that can read it first, and one that writes it later | Without that first step, the older version stops as soon as a row has the new mode |
| New key in the export file | Optional, `EXPORT_VERSION` stays | The older version ignores it |
| Removing or renaming anything | Don't. Stop using it and leave a comment in the schema. | |

Rules behind the table:

- **A schema that reads stored data may only become more tolerant.** A lower maximum or a stricter pattern makes existing
  data unreadable. For example, a lower `MAX_TRANSFERS_PER_RUN` would refuse stored `runs.input` values. Put stricter rules
  into the code that accepts new input.
- **`migrateConfig` is upgraded in memory** on every read, and for every import of an old file. The new form is stored when
  the user saves. So every step stays forever and has no side effects.
- **Never edit an applied migration.** Wrangler does not run it again, so new databases would differ from existing ones.

`test/compat/` checks all of this with data that earlier versions really wrote, see
[testing.md](testing.md#stored-data-of-earlier-versions).

## What an export does not contain

- Credentials, password, sessions and history.
- The Lark account and the access of AI apps. Both have to be connected again.
- **Resets.** An export has only `done` and `uncertain` records. After an import into an empty app, an entry that was reset
  counts as new. That is the same result, but if the new task cannot be confirmed, the app can mistake the task from before
  the reset for it.
- Transfers that were asked for with "Run now" and are still waiting. The next run handles them if they are due.
- Data of automations that this version of the app does not have. Their rows stay in the database.

A full copy is a SQL dump or D1 Time Travel, see [deployment.md](deployment.md#backups).
