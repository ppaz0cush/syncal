# Deployment

The app runs in one Cloudflare account on the Workers Free plan, at `https://syncal.<your subdomain>.workers.dev`.

## First deployment

Requires Node.js 22 or newer and a Cloudflare account. In a copy of this repository:

```sh
npm ci
npx wrangler login
npx wrangler d1 create syncal            # copy the printed id into "database_id" in wrangler.jsonc

umask 077
echo "ENCRYPTION_KEY=$(openssl rand -base64 32)" > ~/syncal-secrets.env
echo "SETUP_TOKEN=$(openssl rand -hex 24)"      >> ~/syncal-secrets.env

npm run build
npm run db:migrate:remote
npx wrangler deploy --secrets-file ~/syncal-secrets.env
```

Then open the address that is printed and continue with [setup.md](setup.md).

Browsers always use HTTPS for `workers.dev`. If you add your own domain, also turn on **Always Use HTTPS** for it in the
Cloudflare dashboard.

Keep `ENCRYPTION_KEY` in a password manager. Without it, the saved credentials cannot be read, and
you would have to enter them and connect Lark again. Everything else is unaffected.

## Update

```sh
npm ci && npm run deploy
```

`npm run deploy` runs all checks, prints a restore point of the database, applies new migrations, then deploys. It asks no
questions, and stops if a step fails. Data, secrets and schedules stay. Migrations run first, because they only add things that the old version ignores. A run that is
interrupted by the update continues by itself.

Before an update with a new migration, also use **Settings > Export data**. The restore point lasts only 7 days, and going
back to it needs [more than one command](#restore-the-database-after-bad-data).

After every update, check that `/api/health` answers and that **Automations** shows the expected next run.

## Roll back the code

```sh
npx wrangler deployments list
npx wrangler rollback <version id>
```

This does not touch the database, and it does not need to: older versions work with newer schemas. There is one exception. If
the newer version changed the form of a configuration and somebody saved it there, the older version cannot use or replace
it. The automation then shows this and does not run, until you deploy a corrected newer version.

Cloudflare refuses a rollback to a version from before a Durable Object class was added or removed.

## Backups

- **Settings > Export data** saves settings, automations, reminder settings of single entries and the transfer records
  as JSON. It contains no passwords, tokens or history. Do this now and then, and before risky changes.
- **D1 Time Travel** restores an earlier state of the database from the last 7 days. It is always on.
- A full SQL dump: `mkdir -p backups && npx wrangler d1 export syncal --remote --output backups/syncal.sql`. It contains
  the password hash and the encrypted credentials, so keep it private. Git ignores `backups/`.

## Recovery

### Restore the database after bad data

An older state of the database does not know the transfers made since then, and would repeat them. It can also have the
automations switched on and a run waiting. So nothing may run between the restore and the import:

1. Switch the automations off, wait until **History** shows no queued or running run, and export the data. A run that has
   already started still finishes, and the export has to contain its transfers.
2. Restore and immediately switch everything off in the older state. Start this between minute 30 and minute 10 of an
   hour, because the hourly check at minute 23 starts overdue runs:

   ```sh
   npx wrangler d1 time-travel restore syncal --timestamp=<time, for example 2027-01-10T08:00:00Z> &&
   npx wrangler d1 execute syncal --remote --command "
     UPDATE automations SET enabled = 0, next_run_at = NULL, follow_up_at = NULL, follow_up_input = NULL;
     DELETE FROM runs WHERE status IN ('queued', 'running');
     DELETE FROM sessions;" &&
   npm run db:migrate:remote
   ```

   If the second or third command fails, repeat it before anything else.
   Then end the access of AI apps, because the older state can contain apps that were disconnected since:

   ```sh
   npx wrangler d1 execute syncal --remote --command "
     DELETE FROM oauth_codes; DELETE FROM oauth_tokens; DELETE FROM oauth_grants;"
   ```

3. Sign in with the password of that time, and import the export from step 1. Importing adds the missing transfer records
   and never removes any.
4. Check **Preview next run**, then switch the automations on.
5. Connect the AI apps again. Lark usually has to be reauthorized too, because it accepts each refresh token only once.

A restore by time uses the last saved point before it. In a test on this database that was half an hour earlier than
asked, and older than the last update, which is why the migrations always have to run. A bookmark is exact: note the one
that `npm run deploy` or `npm run db:bookmark` prints, and use `--bookmark=<bookmark>` in step 2.

### Move to a new account or database

1. In the old app, switch the automations off, wait until **History** shows no queued or running run, then export the
   data. Otherwise both apps create tasks.
2. Deploy as above, sign in, add the connections again, and import the export file. Connect Lark and the AI apps again. Their
   addresses change with the address of the app.
3. Select the connections in the setup, check the preview and enable the automation. Imported automations are never
   enabled automatically.

### Reset the password

```sh
npx wrangler d1 execute syncal --remote --command "
  DELETE FROM oauth_codes; DELETE FROM oauth_tokens; DELETE FROM oauth_grants;
  DELETE FROM sessions; DELETE FROM auth_credential;"
```

The app then asks for the setup token and a new password. All AI apps are disconnected. Nothing else is lost. If you no longer have the token, set a
new one first with `npx wrangler secret put SETUP_TOKEN`. Do this without a break: until the password is set, the setup
token is the only protection.

### Change the encryption key

1. `npx wrangler secret put ENCRYPTION_KEY_PREVIOUS` with the current key.
2. `npx wrangler secret put ENCRYPTION_KEY` with a new one from `openssl rand -base64 32`.
3. Wait for the hourly maintenance, which encrypts all credentials again, and test the connections in the app.
4. `npx wrangler secret delete ENCRYPTION_KEY_PREVIOUS`

If the current key is lost, skip steps 1, 3 and 4 and enter the credentials of every connection again.

## Logs

`npx wrangler tail syncal` shows live logs, and the dashboard keeps those of the last 3 days. They contain error codes and
places in the code, but no credentials and no text from Notion, TickTick or Lark.
