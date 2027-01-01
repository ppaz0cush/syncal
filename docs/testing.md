# Testing

| Layer | Command | What it uses |
| --- | --- | --- |
| Unit and integration | `npm test` | The Workers runtime with a real local D1 and real Durable Objects. External services are faked. |
| Browser | `npm run test:e2e` | The built app, the local Worker with an empty database, and `test/e2e/mock-server.mjs` in place of Notion, TickTick, Cloudflare and Lark. Needs `npx playwright install chromium` once. |
| Live | By hand in the deployed app | Your real accounts, see below |

CI runs the first two for every push to `main` and every pull request. No automated test ever calls a real service.

## Stored data of earlier versions

`test/compat/` protects the user's data. Its fixtures are real: a script used an earlier version like a user does, and the
rows it wrote were saved. Each one is tested as an upgrade, and as what an older version writes after a rollback.

The tests check that the password, sessions, credentials, configuration, settings and history still work, and that the next
run creates exactly the missing tasks. `migrations.test.ts` refuses a changed migration, and one that does more than add.

**When one of these tests fails, the code is wrong, not the fixture.** Never edit a fixture or an expected value to make it
pass: the same data is in the user's database.

Add a fixture after a migration, or when something new is stored:

1. If the new data needs a new situation, add it to `populate.ts`.
2. `npm run test:record` prints the rows and the export file of the current version. Save the rows as
   `database-<number of the last migration>.sql`, with a letter if the name exists.
3. Add it to `FIXTURES` in `stored-data.test.ts`, and the checksum of a new migration to `migrations.test.ts`.
4. Break the code on purpose once, to see that the test notices.

## Live checks

These depend on services that cannot be tested without real tokens:

1. **Integrations > Test** for all connections.
2. **Diagnostics > Verify task creation** on the TickTick connection. It covers the Inbox, all-day dates, the preserved link and
   description, and the lookups that find a task again after an unclear response. It deletes its test task.
3. **Preview next run** with the real database, compared with a few entries in Notion.
4. After the first run: open TickTick, look at Today, and follow the link in one task.
5. The usage of Cloudflare, compared with the dashboard: requests and D1 rows of today, the D1 storage, and under **R2 >
   Overview** the storage and operations of the billing period. Then remove one permission from the token and check that
   its numbers become unknown, and not 0.
6. **Apps**: connect Lark, then connect an AI app and let it read something, send a message to yourself and delete a test
   event. A day later, and again after more than a week, a call still works without a new confirmation.

## Guidelines

- Test behaviour that would hurt if it broke: duplicates, lost data, wrong dates, leaked secrets.
- A bug fix comes with a test that failed before.
- Use synthetic data only. The repository is public.
- Some WSL hosts have a clock that jumps ahead for a moment, so the test timeout is long on purpose.
