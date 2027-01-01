# syncal: guide for AI agents

Personal, single-user web app that runs background automations on Cloudflare's free tier. Read this file first, then
the page in `docs/` for the area you are changing. This is a long-lived app holding real data: **data safety comes
before convenience.**

| Read | Before you |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | change how runs, schedules or duplicate prevention work |
| [docs/data-model.md](docs/data-model.md) | **change anything that is stored**: tables, configuration, effects, exports |
| [docs/extending.md](docs/extending.md) | add an integration, an automation or a page |
| [docs/mcp.md](docs/mcp.md) | touch the access of AI apps, an MCP server or Lark |
| [docs/testing.md](docs/testing.md) | write tests |
| [docs/deployment.md](docs/deployment.md) | deploy, roll back, restore or export |
| [docs/free-tier.md](docs/free-tier.md) | add requests, queries or schedules |
| [docs/security.md](docs/security.md) | touch sign-in, sessions, credentials or logging |

## Commands

| Task | Command |
| --- | --- |
| Install | `npm ci` |
| Lint, typecheck, tests, build | `npm run check` |
| One test file | `npx vitest run test/platform/effects.test.ts` |
| Local app | `npm run db:migrate:local`, then `npm run dev` and open http://localhost:5173 |
| Browser tests | `npm run test:e2e` (CI runs both) |
| Unused files, exports and dependencies | `npx knip` |

Tests run inside the Workers runtime with a real local D1 and real Durable Objects. External services are always faked.

## Map

```
migrations/                 D1 schema, append-only
src/shared/                 Used by Worker and web app; no Worker or DOM APIs
  api.ts                    HTTP contract: endpoints, schemas, types
  usage.ts                  Report on the used limits of an account, the same for every service
  schedule.ts, time.ts      Schedules and time-zone-safe calendar dates
  automations/<type>.ts     Configuration schema, pure rules and action contracts of one automation
  mcp/<id>.ts               Action contracts of one MCP server
src/worker/
  index.ts                  Entry point: fetch, cron, Durable Object exports
  modules.ts                Lists every integration, automation and MCP server, one line each
  api/                      HTTP routes: check the input, call the platform
  platform/                 Generic: auth, sessions, runs, runner, effect ledger, connections, export
  platform/definitions.ts   The extension points: IntegrationDefinition, AutomationDefinition, McpServerDefinition
  platform/oauth/           Access of AI apps: registrations, approvals, tokens
  mcp/                      Addresses for AI apps, /mcp/<id> and /oauth/*: protocol and endpoints, generic
  mcp-servers/<id>/         Tools of one MCP server
  integrations/<service>/   One external service each; knows nothing about automations
  automations/<type>/       One automation each; owns its rules, actions and tables
src/web/
  automations/<type>/       Configuration page of one automation, listed in automations/registry.ts
  apps/                     Apps page, approval page; the account of each MCP server in apps/servers/
  usage/                    Usage page: verdict, limits and apps of any integration that offers `usage`
test/                       Mirrors src/
  compat/                   Data written by earlier versions. Never edit a recorded .sql or .json file, only add new ones.
  e2e/                      Browser tests and the mock Notion/TickTick/Cloudflare/Lark server
```

Dependencies point one way: `automations -> integrations -> platform -> shared`. `mcp-servers` sit beside `automations`, and
`mcp` beside `api`. The platform must never mention a connected
service (Notion, TickTick, Lark, a Cloudflare account), tasks or reminders. Automations never import each other, and
neither do MCP servers.
`.oxlintrc.json` enforces this: if it refuses an import, move the code instead of changing the rule.

## Where to change what

| To change | Look at |
| --- | --- |
| When an entry is due, skipped or excluded | `evaluateEntry` in `src/shared/automations/notion-expiration-reminder.ts` |
| Text or date of the created task | `buildTask` there. `matchesTask` has to recognise old and new tasks. |
| What one run does, and in which order | `src/worker/automations/notion-expiration-reminder/run.ts` |
| Creating a task, or finding one after an unclear answer | `transfers.ts` there |
| Which Notion entries are read | `entries.ts` there |
| Buttons and data of the reminder page | `actions.ts` there, `src/web/automations/notion-expiration-reminder/` |
| Requests to Notion, TickTick or Cloudflare | `src/worker/integrations/<service>/client.ts` |
| A free limit of Cloudflare, or where it is documented | `src/worker/integrations/cloudflare/limits.ts` |
| What is read from Cloudflare, and in which order | `collect.ts` there; datasets in `analytics.ts`, lists in `resources.ts` |
| How the numbers of the usage report are calculated | `metrics.ts` there, R2 in `r2.ts`, apps in `apps.ts` |
| When a limit needs attention, or the page says "All good" | `src/shared/usage.ts`, `judgeUsage` in `src/web/usage/summary.ts` |
| A Lark tool, or the text that explains it to the AI model | `src/worker/mcp-servers/lark/tools/` |
| Requests to Lark, and what happens after an unclear answer | `src/worker/integrations/lark/client.ts` |
| Connecting Lark, and renewing its tokens | `connect.ts` and `account.ts` there |
| The steps for connecting an AI app | `src/web/apps/setup-guide.tsx` |
| Who may use which MCP server | `src/worker/platform/oauth/`, page in `src/web/apps/authorize-page.tsx` |
| Duplicate prevention | `src/worker/platform/effects.ts` |
| Schedules, retries, interrupted runs | `src/worker/platform/{runner,run-queue,follow-up}.ts` |
| Sign-in and sessions | `src/worker/platform/{auth-guard,sessions,password}.ts`, `src/worker/api/protection.ts` |
| Export and import | `src/worker/platform/transfer.ts`, `exportFileSchema` in `src/shared/api.ts` |

## Rules that must not be broken

1. **Never prune, rewrite or re-key the `effects` table.** It is the only thing that prevents finished operations from
   running again. History cleanup deletes from `runs` and `run_items` only. The one way back is `EffectLedger.reset`, and
   only the user may ask for it.
2. **Every external write goes through `ctx.effects.executeOnce`** with a stable key, and every run starts with
   `ctx.effects.verifyUnresolved`. Never call a create endpoint directly and never add automatic retries around one.
   There are two exceptions. A connection diagnostic, which the user starts by hand and which cleans up after itself. And a
   tool call of an AI app, which a person asks for: it is never repeated after an unclear outcome, and says what is done and
   what is unknown, see `docs/mcp.md`. An automation never uses the tools.
3. **An unclear outcome is not a failure.** Timeouts, 5xx and unreadable responses must be verified before a retry.
4. **Never rename** an integration `id`, an automation `type`, the `id` of an MCP server, or the format of an effect key. They are stored data.
5. **Migrations are append-only.** Add a new numbered file; never edit an applied one. Only additive changes, so that the
   previous Worker version keeps working and can be rolled back.
6. **Stored data stays readable forever.** Schemas that read it may only become more tolerant. Config changes need
   `configVersion` + `migrateConfig`, and never drop fields the user filled in. See `docs/data-model.md`.
7. **Secrets** exist only in Worker secrets, in `connections.credentials_enc` and in the `*_enc` columns of `lark_account` and
   `lark_flow`. Tokens of AI apps are stored as hashes. Never log, return or store them. Never
   put upstream error text into messages: TickTick repeats the token in its 401 responses. Only a tool
   may pass on a message of Lark, and only to the AI app that made the call.
8. **Notion and Cloudflare are read-only.** Their clients must not contain any method that writes. Setup steps ask for
   Cloudflare permissions of the level "Read" only.
9. **$0 forever.** No paid Cloudflare feature, trial or third-party service.
10. **The repository is public.** No real names, tokens, page ids or personal data in code, tests or docs.

## Conventions

- Calendar dates are `'YYYY-MM-DD'` strings in the app time zone; instants are epoch milliseconds. Use `src/shared/time.ts`,
  never `new Date('YYYY-MM-DD')` or the server's local time.
- Validate everything that crosses a boundary with zod: requests, stored JSON, external responses.
- Throw `AppError` for expected problems, with a message the user can act on. A service that refuses or does not answer is
  an `IntegrationError`, which `HttpClient` creates. Anything else is reported generically and logged with `logUnexpected`.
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

## Business rules of the Cloudflare usage report

- What could not be read is unknown (`used: null` with a `problem`), never 0. One failed part never fails the report.
- `warnings` are only for a report that is incomplete or misleading, because any entry keeps the page from saying that all
  is well.
- Limits are those of the free plan and are kept by hand. When Cloudflare changes one, check all of `limits.ts` against
  the linked pages and update its date, together with the table in `docs/free-tier.md`.
- R2 is the only service that bills above its free amount. Unknown operations count as the expensive class A.
- Never request the R2 bucket list, which may be billed. Of the settings of a Worker, read only its bindings: they also
  contain the plain-text variables of other apps.
- Cloudflare writes some ids with dashes in one answer and without them in another. Compare them through `readings.ts`.
- Nothing is stored, cached or scheduled.

## Business rules of the access for AI apps

- One address, one pair of permissions and one set of tokens per MCP server. A token for one is worthless at another.
- Only the signed-in user allows an app, on a page that shows where the answer goes. Nothing is sent to an address that the
  app has not registered.
- When it is not clear which server an app means, the request is refused. Never guess.
- Disconnecting keeps the registration of an app. A new password disconnects all apps.
- Lark accepts a refresh token once. Never store one without checking that it replaces the one that was read, and never
  renew outside `getUserAccessToken`.

## Releasing a change

1. `npm run check` and `npm run test:e2e` pass, and the docs match the code.
2. If the change stores something new, `test/compat/` has a new fixture for it. If it needs a migration, the user has a
   recent export.
3. Commit, push to `main`, and wait for CI.
4. `npm run deploy` runs the checks again, prints a restore point, applies migrations and deploys.
5. `/api/health` answers, and **Automations** shows the expected next run. If not, roll the code back first and look for the
   reason afterwards: `docs/deployment.md`.

Update dependencies on purpose, not by the way: `npm outdated`, then `npm update` for compatible versions, `npm audit`, and
both test commands. A new `compatibility_date` in `wrangler.jsonc` is a change like any other.

## Known risks

- Notion, TickTick, Cloudflare and Lark are only simulated in tests. What only real accounts can prove is listed in `docs/testing.md`.
- TickTick cannot look up a deleted task. If the answer to a create request is lost and the user deletes that task within ten
  minutes, it is created once more.
- A copied cookie of the current session survives a password change, see `SECURITY-REVIEW.md`.
- After a rollback, a configuration that was saved in a newer version may not be usable, see `docs/data-model.md`.
- An export contains no resets, see `docs/data-model.md`.
