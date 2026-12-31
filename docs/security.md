# Security

The app is on the public internet, has one user, and holds up to three valuable secrets: a TickTick token with full access
to the account, a Notion token that can read the shared databases, and a Cloudflare token that can read the setup, usage
and invoices of the account.

## Protection

| Threat | Protection |
| --- | --- |
| A stranger sets the first password | Setup needs the `SETUP_TOKEN` secret and works only once |
| Password guessing | scrypt; after 5 failures an address waits 30 seconds, then longer, up to 15 minutes; at most 20 failures per minute from all addresses together |
| An attacker locks the owner out | Existing sessions keep working, and addresses that signed in within 90 days are exempt from the common limit. New addresses are not, see below. |
| Stolen session | Cookie is `HttpOnly`, `Secure`, `SameSite=Strict` with the `__Host-` prefix. Sessions end after 30 days without use, can be ended in the settings, and all others end when the password changes. |
| Another website acts in your name | Every change needs the app's own origin and a JSON body. There is no CORS. |
| Stolen database or backup | Credentials are encrypted with AES-256-GCM and bound to their connection. The key exists only as a Worker secret. Session tokens are stored as hashes. |
| Leaked credentials | They are never returned by the API, exported or logged. Text from the services never gets into errors or logs, because TickTick repeats the token in some of them. |
| Secrets of other Workers | The settings of a Worker can contain plain-text variables. Only the ids and names of its bindings are read from them. The rest is dropped, and never returned, logged or stored. |
| Injected scripts | React escapes all text and blocks `javascript:` links, and the Content Security Policy allows only the app's own script files |
| Crafted import file | It cannot contain credentials, enable an automation or remove transfer records. It can still do harm, see below. |

Only four endpoints work without a session: health, sign-in state, setup and sign-in.

## Reliability

Duplicate prevention and recovery are described in [architecture.md](architecture.md#doing-things-exactly-once), backups
in [deployment.md](deployment.md#backups).

## Accepted risks

- Whoever controls the Cloudflare account controls the app. Use two-factor authentication there.
- There is no second factor in the app. Use a long, random password. For more protection, put Cloudflare Access in front.
- TickTick tokens cannot be limited to creating tasks.
- The Cloudflare token cannot change anything if it was created as described in [setup.md](setup.md), but whoever has it
  can read the code and plain-text variables of all Workers, and with **Billing** also the invoices. Leave **Billing** out
  if that is too much: only the billing period of R2 and the check of the plan need it.
- A stranger can use up the daily free requests of the Cloudflare account. The app then stops until 00:00 UTC, and
  catches up on missed reminders afterwards. It never costs money.
- While somebody guesses passwords from many addresses, you cannot sign in from a new address or do the first setup.
  Somebody who shares your address can make you wait up to 15 minutes.
- The common limit still allows about 28,800 guesses a day, which is why the password must be random.
- Anyone can see whether a password has been set.
- Import only files that you exported yourself. A crafted file can stop or suppress reminders, and can replace the
  configuration of an enabled automation.
- Restoring the database with Time Travel also restores the old password and old sessions. Change the password and end
  the other sessions afterwards.

Known open issues are listed in [SECURITY-REVIEW.md](../SECURITY-REVIEW.md).

## If a secret may have leaked

1. Revoke the token in TickTick, Notion or Cloudflare, create a new one and save it in the connection.
2. Change the password, which ends all other sessions. Then sign out and in again, because the current session keeps
   its cookie.
3. If the Cloudflare account was affected, also [change the encryption key](deployment.md#change-the-encryption-key).
