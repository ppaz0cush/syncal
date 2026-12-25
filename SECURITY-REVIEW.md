# Security review

Reviewed on 2026-12-25 by an independent review agent. It covered commit `b5729ca`: the source code, tests,
dependencies, CI and Git history. The 441 automated tests passed.

**Result:** one low-severity vulnerability, still **open**, and one robustness bug, **fixed** on 2026-12-26. The review
found no way for a stranger to get in, and none to read the stored Notion or TickTick tokens.

## Findings

| # | Severity | File | Lines | Vulnerability | Confidence | Status |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | ⚪ LOW | `src/worker/platform/auth-guard.ts` | 72-87 | A copied cookie of the current session survives a password change | 9/10 | Open |

### 1. A copied cookie of the current session survives a password change

- **Problem:** Changing the password deletes all other sessions, but the current one keeps its token. A copy of that
  cookie works until the session is signed out or expires (30 days without use, 90 days at most).
- **Impact:** Whoever has the copy can read the data, change the automation, and replace or delete connections, but
  cannot read the stored tokens. They need the cookie first, for example through malware on the owner's computer.
- **Until it is fixed:** After changing the password, sign out and in again.
- **Suggested fix:** Give the current session a new token in the same database batch, and send the new cookie with the
  response.

## Robustness bug (fixed)

### An import file with an impossible time makes every later run fail

- **Problem:** `at` in the transfer records of an import file accepted any number. For an `uncertain` record with a value
  such as `8.64e15`, formatting the time threw a `RangeError` in the reminder's `run.ts`. The app could not resolve such a
  record.
- **Impact:** Reminders stopped. This needed a crafted file that the signed-in owner imports.
- **Fix:** Times that no date can hold are refused with the whole file, and a time in the future becomes the time of the
  import. Tests: `test/platform/transfer.test.ts`, `test/platform/effects.test.ts`.

## Accepted risks

See [docs/security.md](docs/security.md#accepted-risks).

## Checked without findings

- **Access:** only health, sign-in state, setup and sign-in work without a session.
- **Setup and sign-in:** repeated or simultaneous setup, parallel guesses, session fixation, cookie attributes, expiry.
- **Requests from other websites:** exact origin check, JSON only, no CORS, body limits.
- **Stored tokens:** AES-256-GCM, bound to the connection. Not found in responses, exports, logs or the run history.
- **Injection:** all SQL values are bound, `javascript:` links are blocked, and the CSP allows only the app's own scripts.
- **Outgoing requests:** fixed service addresses, redirects are not followed.
- **Supply chain:** no known vulnerabilities in the dependencies, no real secrets in the Git history or the built files,
  read-only CI permissions.

## Not covered

- The deployed app: quota exhaustion and alarms. Response headers were checked separately after the deployment.
- Whether another `workers.dev` account could influence `CF-Connecting-IP`. If so, the common limit still slows down
  guessing, but somebody who knows the owner's address could make the owner wait.
- Changes made after the reviewed commit.
