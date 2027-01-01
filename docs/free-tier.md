# Free tier

The app needs only the Workers Free plan and no payment method. If a daily limit is reached, requests fail until 00:00
UTC. The free plan never bills. Limits as of December 2026, see the Cloudflare documentation for
[Workers](https://developers.cloudflare.com/workers/platform/limits/),
[D1](https://developers.cloudflare.com/d1/platform/pricing/) and
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/).

| Resource | Free limit | Expected use | Share |
| --- | --- | --- | --- |
| Worker requests | 100,000 per day | Up to a few hundred, and one per call of an AI app | < 1 % |
| Durable Object requests | 100,000 per day | About 100 | < 1 % |
| Durable Object duration | 13,000 GB-s per day | Less than 4 GB-s per run | < 1 % |
| D1 rows read | 5 million per day | Less than 50,000 | 1 % |
| D1 rows written | 100,000 per day | Tens to hundreds | < 1 % |
| D1 storage | 500 MB per database | About 1 MB per 1,000 transfers | < 1 % |
| Cron triggers | 5 per account | 1, for any number of automations | |
| Static files | 20,000 per Worker | About 1,300, mostly the catalog of Lark APIs | 7 % |
| D1 databases | 10 per account | 1 | |

Loading the usage of a Cloudflare account costs one Worker request, one Durable Object request and a few GB-s, and stores
nothing. It makes 30 external requests for 6 Workers, two more for each further Worker, and one for each Pages project
with a deployment this month. This happens only on request, never on a schedule.

The expected use is an estimate for one user, one daily automation and a few hundred Notion entries. The dashboard under
**Workers & Pages > syncal > Metrics** shows the real numbers.

These limits belong to the account, so other Workers in it share them.

## Limits that shape the code

- **Calls of AI apps run in the Worker**, with 10 ms of CPU. They mostly wait for Lark. Answers of Lark above 2 MB are refused,
  because parsing them takes too long.
- **10 ms of CPU per request.** Anything heavy runs in a Durable Object, which has 30 s: runs, tables with Notion
  entries, password hashing, export and import.
- **50 external requests per invocation.** A run stops at about 45 and continues in a follow-up run a minute later. One
  run creates at most 15 tasks.
- **100 entries per Notion request, about 3 requests per second.** So Notion decides how long the table takes, not
  Cloudflare. Entries with an excluded status are filtered by Notion and cost nothing: a database with 2,000 entries, of
  which 1,700 are completed, needs 3 requests instead of 20. **Show completed** reads all of them.
- **Rate limits of Notion and TickTick.** Reading waits as long as `Retry-After` asks, up to 20 seconds, and is then
  repeated. Creating a task is never repeated within a run. What is left is done by the next run.

## The limits that the app reports

`src/worker/integrations/cloudflare/limits.ts` holds every free limit of Cloudflare, with the date it was checked and its
source. Cloudflare has no interface for them, so a change has to be entered there by hand, and in the table above.

## Strangers

Apps register without a sign-in, which writes to the database. So there are at most 20 registrations per network and 500 in
total per day, and rate limits in front of them that cost nothing.

## Where it could get tight

| What | When | What to do |
| --- | --- | --- |
| Open Notion entries | More than 3,000 | The app says that not every entry was checked. 100 entries cost one external request, so `MAX_ENTRIES` can only be raised a little. |
| Crons of the account | Other projects use all 5 | syncal needs one. It is a safety net, so the automations keep running without it, but old history is no longer deleted. |
| Usage of an account with many Workers | More than about 13 | 45 external requests are not enough to read what every Worker uses, so some apps are incomplete. From about 28, the cron triggers are unknown too. All other totals stay correct. |
| Many automations that run every few minutes | Hundreds of runs per hour | Durable Object duration is the first limit. Use longer intervals. |
