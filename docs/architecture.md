# Architecture

```mermaid
flowchart LR
  Browser -->|static files| Assets[Static assets]
  Browser -->|/api| Worker[Worker: Hono API]
  Apps[AI apps] -->|/mcp, /oauth| Worker
  Worker --> Lark
  Worker --> Guard[AuthGuard<br/>Durable Object]
  Worker --> D1[(D1)]
  Worker --> Runner[AutomationRunner<br/>one Durable Object per automation]
  Cron[Hourly cron] --> Worker
  Runner -->|alarm| Runner
  Runner --> D1
  Runner --> Services[Notion, TickTick, Cloudflare]
```

One Worker serves the web app and the API. D1 holds all data. Durable Objects hold none that matters: they run the
automations and can be rebuilt from D1 at any time.

## Layers

`automations -> integrations -> platform -> shared`, one way only. `mcp-servers` sit beside the automations. `npm run lint` refuses imports in the other direction.

| Layer | Owns | Must not know |
| --- | --- | --- |
| `src/worker/platform` | Sign-in of the user and of AI apps, connections, encryption, schedules, runs, retries, effect ledger, export | Any service or automation |
| `src/worker/integrations/<service>` | The client, credentials form and connection test of one service | Automations |
| `src/worker/automations/<type>` | Rules, configuration, actions and tables of one automation | Other automations |
| `src/worker/mcp-servers/<id>` | Tools of one MCP server, and the actions for its account | Automations, other servers |
| `src/worker/mcp` | Addresses for AI apps: protocol, tokens, descriptions | Any service or server |
| `src/worker/api` | HTTP routes: input checks, sessions, error responses | Any service or automation |
| `src/web` | Shell and shared components; one folder per automation page | |

`src/worker/modules.ts` is the only place that knows all modules. It hands them to `platform/registry.ts`, where the platform
finds them. A new module is one folder plus one line there. See [extending.md](extending.md).

## Running an automation

1. The `AutomationRunner` of an automation sets its alarm to the next scheduled time. "Run now" and retries queue a run
   and set the alarm to now.
2. The alarm executes the queued run. Everything that changes an automation goes through this one object, so two runs
   never overlap. Unique indexes in D1 guarantee the same a second time.
3. A run records its results in `runs` and `run_items`, then the alarm is set again.

If the Worker is restarted during a run, the next alarm marks the run as interrupted and starts a follow-up run. If an
alarm is lost, the hourly cron sets it again. If scheduled times were missed, one run makes up for all of them.

## Doing things exactly once

An external service can create a task and lose the answer. A plain retry would then create a second one. TickTick has no
idempotency keys, so the app keeps its own ledger, the `effects` table, with one permanent row per operation:

```mermaid
stateDiagram-v2
  [*] --> claimed: before the request
  claimed --> done: confirmed
  claimed --> failed: certainly not executed
  claimed --> uncertain: timeout, 5xx, unreadable answer, crash
  uncertain --> done: found by the lookup
  uncertain --> failed: certainly missing, or decided by the user
  failed --> claimed: next run
  done --> failed: reset by the user
```

- The key says what may happen only once. For the reminder it is `<page id>:<expiration date>`.
- `done` is never repeated by itself. Nothing deletes these rows, not even the history cleanup.
- Only the user can make a finished operation possible again, with **Reset** on a transferred entry. This performs nothing.
  The row keeps the id of the old task, so that a later search does not mistake it for the new one.
- An unclear operation is checked after 10 minutes, so that a late request cannot arrive after the check. The reminder
  searches the open, completed and dismissed tasks for the Notion link and the expiration date in the description.
- If the search cannot decide, nothing is repeated. The user decides in the app. This includes a search that finds nothing
  after the connection or its token was replaced, because the task could be in the previous account.

## Reading the usage of an account

An integration can report how much of its account's limits is used. The one for Cloudflare does.
`GET /api/connections/:id/usage` reads everything anew, and nothing is stored, cached or scheduled. It runs in the Durable
Object that also does exports, because parsing the answers can take more than the 10 ms of CPU that a request has.

- `collect.ts` reads the lists and the analytics first, then the cron triggers, then what each Worker is bound to. When
  the request budget is used up, the rest stays unknown.
- `report.ts` turns this into the report without any request. All free limits are in `limits.ts`.
- A part that could not be read is `used: null` with the reason. It is never shown as 0, and never fails the other parts.

## Serving AI apps

Every MCP server has its own address, `/mcp/<id>`, and shares the sign-in with the others. See [mcp.md](mcp.md).

## Data

| Table | Content | Lifetime |
| --- | --- | --- |
| `effects` | Ledger of external operations | **Permanent** |
| `automations` | Enabled state, schedule, configuration, internal state | Permanent |
| `ner_overrides` | Reminder settings of single entries, by Notion page id | Permanent |
| `connections` | Accounts with encrypted credentials | Until deleted |
| `settings`, `auth_credential` | Time zone, retention; password hash | Permanent |
| `runs`, `run_items` | History | Retention setting, 90 days by default |
| `oauth_clients`, `oauth_grants`, `oauth_codes`, `oauth_tokens` | AI apps and what the user allowed them, hashes only | Until disconnected, a year at most. Unused registrations: a day |
| `lark_account`, `lark_flow` | The Lark account with encrypted tokens; a confirmation in progress | Until disconnected; minutes |
| `sessions` | Signed-in browsers, token hashes only | 30 days without use, 90 days at most |

Schema changes are numbered files in `migrations/`. They only add, so the previous version of the app still works after
a migration. Configurations have a version and are upgraded in memory when they are read. The new form is stored when the
user saves. A configuration written by a newer version is never overwritten. How to change stored data:
[data-model.md](data-model.md).

## Decisions

| Decision | Reason |
| --- | --- |
| Cloudflare Workers with one deployment | Free, no server to maintain, assets and API on one origin |
| D1 as the source of truth | SQL, migrations, 7 days of point-in-time recovery. Durable Object storage is harder to inspect, export and restore. |
| Durable Object alarms for schedules, not one cron per automation | A cron run has 10 ms of CPU on the free tier, an alarm 30 s. An account has only 5 crons. Alarms also give per-automation order without locks. |
| No Queues or Workflows | One object per automation already provides order, retries and recovery, with fewer parts and limits |
| Automation-specific code, no workflow language | Each automation has its own rules and page. A generic engine would cost more than it saves for one user. |
| TickTick through its official Open API with a personal token | Documented, works with a free account, creates tasks in the Inbox |
| Notion through its official API, read only | The client contains no method that writes |
| Cloudflare usage read on request, without history | The dashboard of Cloudflare has the history. A schedule would use up the limits it reports. |
| One address per MCP server | An app loads all tools of an address, and access to one account must not open the others |
| The approval page is part of the web app | Reuses the sign-in, and works with the strict session cookie |
| MCP calls run in the Worker, not in a Durable Object | They mostly wait for Lark, which costs no CPU time |
| Own sign-in with a password | No third party, no domain needed. Cloudflare Access would be another product to configure. |
| Raw SQL without an ORM | Few queries, and what runs is what is written |
