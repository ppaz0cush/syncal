# Testing

| Layer | Command | What it uses |
| --- | --- | --- |
| Unit and integration | `npm test` | The Workers runtime with a real local D1 and real Durable Objects. External services are faked. |
| Browser | `npm run test:e2e` | The built app, the local Worker with an empty database, and `test/e2e/mock-server.mjs` in place of Notion and TickTick. Needs `npx playwright install chromium` once. |
| Live | By hand in the deployed app | Your real accounts, see below |

CI runs the first two for every push to `main` and every pull request. No automated test ever calls a real service.

## Live checks

These depend on services that cannot be tested without real tokens:

1. **Integrations > Test** for both connections.
2. **Diagnostics > Verify task creation** on the TickTick connection. It covers the Inbox, all-day dates, the preserved link and
   description, and the lookups that find a task again after an unclear response. It deletes its test task.
3. **Preview next run** with the real database, compared with a few entries in Notion.
4. After the first run: open TickTick, look at Today, and follow the link in one task.

## Guidelines

- Test behaviour that would hurt if it broke: duplicates, lost data, wrong dates, leaked secrets.
- A bug fix comes with a test that failed before.
- Use synthetic data only. The repository is public.
- Some WSL hosts have a clock that jumps ahead for a moment, so the test timeout is long on purpose.
