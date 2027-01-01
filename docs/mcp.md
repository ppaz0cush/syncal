# AI apps (MCP)

AI apps such as Claude, ChatGPT or Copilot can use accounts of the owner through the Model Context Protocol. Every MCP
server has an address of its own. They share the sign-in, the approval page and the **Apps** page.

| Server | Address | What it offers |
| --- | --- | --- |
| Lark | `/mcp/lark` | 31 tools for messages, contacts, documents, drive, wiki, calendar, tasks, Base and spreadsheets, and for every other Lark API |

Separate addresses instead of one for everything, because an AI app loads the tools of an address into every
conversation, and because access to one account must not be access to all of them.

## How an app gets access

```mermaid
sequenceDiagram
  App->>Worker: POST /mcp/lark without a token
  Worker-->>App: 401 with the address of the description
  App->>Worker: /.well-known/…, POST /oauth/register
  App->>Browser: opens /oauth/authorize?…
  Browser->>Worker: POST /api/mcp/authorize/preview, then decide
  Browser->>App: code
  App->>Worker: POST /oauth/token
  App->>Worker: POST /mcp/lark with the token
```

- `/oauth/authorize` is a page of the web app, not a route of the Worker. The session cookie is `SameSite=Strict`, so the
  browser does not send it when another site opens the page. The requests of the page itself do send it.
- An app says who it is in one of two ways. It registers itself, so its name proves nothing. Or its id is the address of a
  description, which proves the host. The approval page shows the difference.
- The approval page shows the host of a website, or the scheme of a desktop app. Schemes that a website can handle are
  refused. **Allow** works only after the page was in front for a second, and changes have to be allowed on purpose.
- A token works for one server only. The access token is valid for an hour. A refresh token can be used once, for 90
  days, and after a year the user has to approve again. When a used refresh token comes back later than 30 seconds, it was
  copied, and the access ends. Used tokens are therefore kept as long as the approval.
- An app that does not name the server with `resource` is asked by its permissions, `<id>.read` and `<id>.write`. With
  several servers and neither, the request is refused. Nothing is guessed.
- **Disconnect** deletes the approval and its tokens, but keeps the registration, because apps remember their id. A new
  password disconnects every app.

## Tools that change something

They are the exception to the effect ledger, which protects automations. A person asks for each call and sees the answer,
and the same call twice can be intended. So instead of preventing a repetition, the answer has to make clear what happened:

- A call is repeated automatically only after a refused token or a rate limit. Then Lark has certainly done nothing.
- No answer, a server error or an unreadable answer means that the outcome is **unknown**. The error says so, and tells the
  AI model to look before it tries again.
- A tool that needs several writes says which of them are done when a later one fails (`afterDone`).
- Appending rows needs a broader permission than writing. Only when Lark refuses for that reason, the tool finds the last
  row by reading the whole sheet and writes below it.

An automation that uses Lark must go through `ctx.effects` like any other.

## The Lark account

There is one. It is not a connection under **Integrations**, because those keep credentials that the user enters, while
Lark gives out tokens that the app has to renew. The user confirms twice in Lark: a personal Lark app, then its
permissions. No redirect address has to be configured.

- Lark accepts a refresh token only once. Renewals take turns with a lease in D1, and the new token is stored even when the
  app that caused the renewal has disconnected.
- Lark forgets an access that is not renewed for 7 days. The hourly job renews it when less than 3 days are left.
- After 365 days Lark asks the user again. The **Apps** page shows when.
- Text from Lark goes to the AI app only, which needs it to correct a call. It is never logged or stored.

`public/lark-catalog/` describes all Lark APIs for the tools `lark_api_search` and `lark_api_describe`. It comes from an
npm package of Lark (MIT, see `NOTICE.txt` there). `npm run lark:catalog` builds it again.

## Connect an app

Copy the address from the **Apps** page. In Claude and ChatGPT, add it as a custom connector. For others:

```sh
copilot mcp add --transport http lark <address>
claude mcp add --transport http lark <address>
```

VS Code, Cursor, OpenCode and others take it as a remote MCP server with Streamable HTTP and OAuth.

| Problem | What to do |
| --- | --- |
| The approval page says that the app is not registered | Remove the server in the app and add it again |
| "has not granted" a permission | Open the link in the message and choose **Reauthorize** |
| "has to be confirmed again" | **Apps > Reauthorize** |
| A tool that changes things is missing | The app may only read. Disconnect it, connect it again and allow changes |
| "Too many requests" | 120 calls per minute and app. Wait a minute |

The protocol was checked with the official suite, `npx @modelcontextprotocol/conformance server`. What fails there needs the
test tools of its reference server, or runs into the limit of 120 calls per minute.
