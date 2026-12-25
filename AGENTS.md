# syncal: guide for AI agents

Personal, single-user web app that runs background automations on Cloudflare's free tier. Read this file first, then
the page in `docs/` for the area you are changing. This is a long-lived app holding real data: **data safety comes
before convenience.**

## Commands

| Task | Command |
| --- | --- |
| Install | `npm ci` |
| Everything CI runs | `npm run check` (lint, typecheck, tests, build) |
| One test file | `npx vitest run test/platform/effects.test.ts` |
| Local app | `npm run db:migrate:local`, then `npm run dev` and open http://localhost:5173 |
| Browser tests | `npm run test:e2e` |

Tests run inside the Workers runtime with a real local D1 and real Durable Objects. External services are always faked.

## Map

```
migrations/                 D1 schema, append-only
src/shared/                 Used by Worker and web app; no Worker or DOM APIs
  api.ts                    HTTP contract: endpoints, schemas, types
  schedule.ts, time.ts      Schedules and time-zone-safe calendar dates
  automations/<type>.ts     Configuration schema, pure rules and action contracts of one automation
src/worker/
  index.ts                  Entry point: fetch, cron, Durable Object exports
  platform/                 Generic: auth, sessions, runs, runner, effect ledger, connections, export
  platform/definitions.ts   The two extension points: IntegrationDefinition and AutomationDefinition
  integrations/<service>/   One external service each; knows nothing about automations
  automations/<type>/       One automation each; owns its rules, actions and tables
src/web/
  automations/<type>/       Configuration page of one automation, listed in automations/registry.ts
test/                       Mirrors src/; test/e2e/ holds browser tests and the mock Notion/TickTick server
```

Dependencies point one way: `automations -> integrations -> platform -> shared`. The platform must never mention Notion,
TickTick, tasks or reminders. Automations never import each other.

## Rules that must not be broken

1. **Never prune, rewrite or re-key the `effects` table.** It is the only thing that prevents finished operations from
   running again. History cleanup deletes from `runs` and `run_items` only. The one way back is `EffectLedger.reset`, and
   only the user may ask for it.
2. **Every external write goes through `ctx.effects.executeOnce`** with a stable key, and every run starts with
   `ctx.effects.verifyUnresolved`. Never call a create endpoint directly and never add automatic retries around one.
   The only exception is a connection diagnostic, which the user starts by hand and which cleans up after itself.
3. **An unclear outcome is not a failure.** Timeouts, 5xx and unreadable responses must be verified before a retry.
4. **Never rename** an integration `id`, an automation `type`, or the format of an effect key. They are stored data.
5. **Migrations are append-only.** Add a new numbered file; never edit an applied one. Only additive changes, so that the
   previous Worker version keeps working and can be rolled back.
6. **Config changes need `configVersion` + `migrateConfig`.** Never drop fields the user filled in.
7. **Secrets** exist only in Worker secrets and in `connections.credentials_enc`. Never log, return or store them. Never
   put upstream error text into messages: TickTick repeats the token in its 401 responses.
8. **Notion is read-only.** The Notion client must not contain any method that writes.
9. **$0 forever.** No paid Cloudflare feature, trial or third-party service.
10. **The repository is public.** No real names, tokens, page ids or personal data in code, tests or docs.

## Conventions

- Calendar dates are `'YYYY-MM-DD'` strings in the app time zone; instants are epoch milliseconds. Use `src/shared/time.ts`,
  never `new Date('YYYY-MM-DD')` or the server's local time.
- Validate everything that crosses a boundary with zod: requests, stored JSON, external responses.
- Throw `AppError` for expected problems, with a message the user can act on. Anything else is reported generically.
- Free-tier limits shape the code: a Worker request gets 10 ms of CPU, an invocation 50 external requests. Heavy work
  runs in the `AutomationRunner` Durable Object. See `docs/free-tier.md`.
- Comment only what the code cannot say. Prefer deleting code over adding options.
- Tests cover behaviour that would hurt if it broke. A bug fix comes with a test that failed before.

## Business rules of the Notion Expiration Reminder

- One TickTick task per Notion entry **and expiration date**. Key: `<page id>:<expiration date>`. Renaming an entry or
  changing its reminder setting never creates another task; a new expiration date does, and so does a run after the
  user has reset the entry.
- An entry is due when `today >= expiration - lead days` in the app time zone. Missed days are caught up.
- The task is all-day, in the Inbox, due on the day it is **created**, titled `<name> — Expires dd/MM/yyyy`, with the
  original date and the Notion URL in its description.
- Entries that expired before the first use of the automation are skipped, so the first run cannot flood TickTick.
- Nothing is ever synchronised back. Created tasks are never changed, and Notion is never written to.
- The table, the preview and the run share one planner, `evaluateEntry`. Change rules there, nowhere else.

## Before you finish

`npm run check` passes, docs match the code, and data written by the previous version still works.
