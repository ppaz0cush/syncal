# Extending syncal

There are three extension points, both defined in `src/worker/platform/definitions.ts`:

- An **integration** talks to one external service. It knows nothing about automations.
- An **automation** owns its rules, configuration, actions and data. It uses integrations, and may use several or none.
- An **MCP server** offers tools to AI apps. It uses integrations too.

Neither needs changes to the platform, the shell or other modules. If you are about to edit `platform/` for one
automation, look for a way to do it inside the automation first.

## Add an integration

1. Create `src/worker/integrations/<id>/` with a client and an `IntegrationDefinition`.
2. Build the client on `HttpClient` from `platform/http.ts`. It provides timeouts, the request budget, `Retry-After`,
   and errors that say whether a request may have taken effect. Pass `ctx.onError`, so that rejected credentials show up
   on the connection.
   - Set `idempotent: true` only if repeating the request changes nothing. Only those are retried.
   - Validate responses with zod, and ignore fields you do not know.
   - Never put response text into errors or logs. It can contain secrets.
3. Implement `test` as a read-only check. Add `diagnostics` if a real write has to be verified; it must clean up.
4. Add `usage` if the service has limits worth watching. It returns a `UsageReport` from `src/shared/usage.ts`, and the
   connection then appears on the usage page. It must only read. It has the same budget as a run, about 45 requests. What
   could not be read is `used: null` with a `problem`, never 0.
5. Add one line to `src/worker/modules.ts`.

The credential form, the setup steps, encryption, several accounts and the connection tests come from the definition.

## Add an automation

1. Put the config schema, the pure rules and the action schemas into `src/shared/automations/<type>.ts`.
2. Create `src/worker/automations/<type>/` with an `AutomationDefinition` and add one line to `src/worker/modules.ts`. Its
   row is created automatically, disabled, with the default schedule.
3. Need own tables? Add a migration. Prefix the tables, and include an `automation_id` column.
4. Write tests in `test/automations/`.

### Rules for `run`

A run can be repeated after a crash, a retry or a missed schedule. So:

1. Call `ctx.effects.verifyUnresolved(lookup)` first. It settles earlier writes with an unclear outcome.
2. Decide what to do.
3. Make every external write through `ctx.effects.executeOnce(key, …)`. The key says what must happen only once, for
   example `<page id>:<expiration date>`. It is stored permanently, so choose it well and never change its format.
4. Record results with `ctx.recordItem`, but only those worth reading.
5. A run may make about 45 external requests. When it reaches a limit, return `followUp: { kind: 'continue' }`.

Automations that only read or only write to their own tables need none of the effect calls.

### Changing the configuration later

Increase `configVersion` and handle the old version in `migrateConfig`. Never drop fields the user filled in. If only an
optional field with a default is added, the schema alone is enough. What both mean for a rollback is in
[data-model.md](data-model.md#changing-stored-data), as are the rules for all other stored data.

## Add an MCP server

1. Create `src/worker/mcp-servers/<id>/` with an `McpServerDefinition` and add one line to `src/worker/modules.ts`. That is
   all it takes for the address `/mcp/<id>`, the permissions, the approval page and the **Apps** page. The id is stored
   and part of the address, so it never changes.
2. Requests to the service belong into `src/worker/integrations/<service>/`, so that automations can use them too.
3. Start the names of the tools with the id, and describe them for somebody who knows nothing else. Mark each tool that can
   change something with `write: true`.
4. Follow [the rules for tools that change something](mcp.md#tools-that-change-something).
5. An account that the user has to connect gets `actions`, with their schemas in `src/shared/mcp/<id>.ts`, and a component
   in `src/web/apps/servers/registry.ts`. Work that has to be done regularly goes into `maintain`.
6. A call has 10 ms of CPU and 50 external requests. Waiting costs nothing, parsing large answers does.

## Add a configuration page

Without one, an automation gets a page with status, schedule, runs and history. To add its own part:

1. Create `src/web/automations/<type>/index.tsx` and export `Page`. Optionally export `ConfirmStart`, which can show a
   preview before the automation is enabled or run by hand.
2. Add one line to `src/web/automations/registry.ts`. The page is loaded only when it is opened.
3. Load and change data through the automation's `actions` with the client in `src/web/api/`.
4. Use the components in `src/web/ui/`, so that states, colours and accessibility stay consistent.

## Webhooks

Not implemented, because nothing needs them yet. A webhook would be a public route that verifies the sender's
signature, stores the event and starts a run with it as `input`. The work itself belongs into the run, where the effect
ledger protects it.

## Checklist

- `npm run check` and `npm run test:e2e` pass.
- The platform and the shell still mention no specific service.
- `test/compat/` passes, and has a new fixture if something new is stored.
- `AGENTS.md` lists new business rules, and the pages in `docs/` match the code.
