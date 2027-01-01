# Setup

For a deployed app. See [deployment.md](deployment.md) for how to get there.

## 1. Set the password

Open the app. The first visit asks for the setup token (the `SETUP_TOKEN` secret of the Worker) and a new password. This
works only once.

## 2. Connect Notion

1. Open <https://www.notion.so/profile/integrations> and create an internal integration in your workspace.
2. Under Capabilities, select only **Read content**. The app never writes to Notion.
3. Open the database in Notion as a full page and choose **••• > Connections** to add the integration.
4. In the app, open **Integrations**, add a Notion connection and paste the internal integration secret.

## 3. Connect TickTick

1. In the TickTick web app, click your avatar and open **Settings > Account > API Token**. TickTick Free is enough.
2. Create a token, then add a TickTick connection with it.
3. Choose **Diagnostics** and run **Verify task creation** once. It creates one labelled test task in your Inbox, checks the date, the all-day
   setting, the description and the link, checks that the app can find the task again, and deletes it.

The token gives full access to your TickTick account. You can revoke it in TickTick at any time.

## 4. Configure the Notion Expiration Reminder

1. Choose both connections, the database, the expiration property, and optionally the status property with the statuses
   that count as completed. Entries with these statuses never get a task and are not loaded, which keeps the app fast when
   the database grows. **Show completed** above the table loads them.
2. Choose the default reminder. In the table, single entries can use another number of days or be disabled.
3. Open **Preview next run**. It shows exactly which tasks would be created and creates nothing.
4. Enable the automation. The app shows the first run's tasks again before it starts.

Entries that expired before the first use are skipped, so old entries do not flood TickTick. To include some of them, set
**Ignore entries that expired before** to an earlier date. Choosing another database or expiration property counts as a
first use again.

## 5. Connect Cloudflare (optional)

This shows how much of the free limits of a Cloudflare account is used, by all its Workers and Pages projects.

1. In the app, open **Integrations** and add a Cloudflare connection. Its link opens the form for a new API token with
   most permissions already selected.
2. Select exactly these account permissions, each with **Read** and never with **Edit**: Account Analytics, Account
   Settings, Billing, Cloudflare Pages, D1, Hyperdrive, Queues, Vectorize, Workers KV Storage, Workers Scripts.
3. Under **Account Resources**, choose the one account that you want to see. A token for several accounts is refused.
4. Create the token and paste it. **Test** lists every permission and whether it works.

A missing permission breaks nothing: the numbers that need it are shown as unknown. **Billing** also lets the token read
your invoices. The app uses it only to find the billing period of R2 and the plan. Without it, R2 is counted by calendar
month.

## 6. Connect Lark and AI apps (optional)

1. Open **Apps** and choose **Connect Lark**. Confirm twice in Lark: first the new personal Lark app, then its permissions.
   The page continues by itself.
2. Copy the address and add it to the AI app as a remote MCP server.
3. The app opens syncal and asks for access. Without **Also allow changes** it can only read.

More about it, with commands for some apps: [mcp.md](mcp.md).

## How reminders behave

- A task is created once per entry and expiration date. Renaming the entry, changing its reminder, or completing or
  deleting the task does not create another one. A new expiration date does.
- **Reset** on a transferred entry makes the app forget that transfer. This creates nothing by itself: the entry follows
  its settings again. If its transfer date has come, the next run creates a new task, unless you disable its reminder.
  The old task stays in TickTick.
- The task is due on the day it is created, so it appears in Today. If the app missed some days, it catches up.
- After that the task is yours. The app never changes it and never writes to Notion.
- One exception to "once": if TickTick did not confirm a new task, the app looks for it about 10 minutes later. It cannot
  find a task that you deleted before that, or moved to another list and also left without a date or postponed by about
  two weeks. Such a task is created again.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| "Rejected the credentials" | The token was revoked or replaced. Edit the connection and paste a new one. |
| The database is not in the list | Add the integration to the database in Notion (step 2.3), then reload the list. |
| "No longer exists in Notion" | A configured property was deleted. Choose another one in the setup. |
| A task shows up on another day | Compare the time zone in **Settings** with the one in TickTick. The connection test does this too. |
| A transfer is **Unconfirmed** | TickTick did not answer clearly, so the task may or may not exist. The app checks this after about 10 minutes and never creates a second task on a guess. If it cannot find out, look in TickTick and choose **The task exists** or **Create it again**. This is also needed after the token or the connection was replaced, because the task could be in another account. |
| A run was interrupted | It continues by itself. Finished transfers are not repeated. |
| A usage number is unknown | Its text says why. Usually the token lacks a permission: edit the token in Cloudflare, which keeps its value, then choose **Test**. |
| Usage differs from the Cloudflare dashboard | Days and months start at 00:00 UTC. Storage can be a day old, and the numbers of R2 are an estimate. |
| Nothing runs | Check that the automation is enabled and that nothing is missing in its setup. **History** shows errors. |
| Password forgotten | See [deployment.md](deployment.md#reset-the-password). |
