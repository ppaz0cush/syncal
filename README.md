# syncal

A private, single-user web app that runs personal background automations on Cloudflare's free tier.

The first automation is the **Notion Expiration Reminder**. It reads a Notion database, and shortly before an entry
expires it creates one TickTick task that shows up in Today: `Example subscription — Expires 10/01/2027`, with a link
to the Notion page. It creates that task once per entry and expiration date, unless you reset the entry.

It can also show how much of the free limits of a **Cloudflare account** is used, in total, per resource and per app.

It is also a **remote MCP server**: AI apps such as Claude, ChatGPT or Copilot can work with your Lark account, as far as you
allow each of them.

- **Automations**: status, schedule, last and next run, run now, retry, configuration
- **History**: every run with its results and errors
- **Usage**: free limits of the connected Cloudflare account
- **Integrations**: several accounts per service, credentials encrypted and never shown again
- **Apps**: addresses for AI apps, the Lark account behind them, and which app may do what
- **Settings**: time zone, history retention, password, sessions, export and import

Built with TypeScript, React, Hono, Cloudflare Workers, D1 and Durable Objects. One Worker serves everything.

## Local development

Requires Node.js 22 or newer. No Cloudflare account is needed.

```sh
npm ci
cp .dev.vars.example .dev.vars     # fill in ENCRYPTION_KEY and SETUP_TOKEN as described there
npm run db:migrate:local
npm run dev                        # http://localhost:5173
```

To try it without real accounts, start `node test/e2e/mock-server.mjs`, uncomment the mock URLs in `.dev.vars`,
and use the tokens `notion-valid`, `ticktick-valid` and `cloudflare-valid`.

Use Chrome, Edge or Firefox for this: Safari does not keep the session cookie without HTTPS. The deployed app has HTTPS.

`npm run check` runs lint, type checks, tests and the build. `npm run test:e2e` runs the browser tests.

## Documentation

| Page | Content |
| --- | --- |
| [Setup](docs/setup.md) | First use, credentials for Notion, TickTick and Cloudflare, troubleshooting |
| [Deployment](docs/deployment.md) | Deploying, updating, rolling back, backups and recovery |
| [Architecture](docs/architecture.md) | How it works, and why it was built this way |
| [Data model](docs/data-model.md) | What is stored, who owns it, and how to change it safely |
| [Extending](docs/extending.md) | Adding an integration, an automation, an MCP server or a page |
| [AI apps](docs/mcp.md) | MCP servers, how apps get access, the Lark account |
| [Testing](docs/testing.md) | Test layers, and what has to be tested with real accounts |
| [Free tier](docs/free-tier.md) | Limits, expected usage and future bottlenecks |
| [Security](docs/security.md) | Sign-in, secrets and threat model |
| [AGENTS.md](AGENTS.md) | Rules and conventions for AI agents working on this repository |
