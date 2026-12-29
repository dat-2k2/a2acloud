# The account page

`https://<hub>/account`. Someone signs in with GitHub and manages their own access: API keys, connected apps, sessions and the account itself. It exists
only when [signing in](login.md) is set up. Who may sign in is decided by the hub's owner, on the [owner's page](owner-page.md) or the command line. The page shows no messages.

## What it does

| Part | Shows | Changes |
|---|---|---|
| API keys | Name, created, last used, end date. Never the value | Create one (shown once), revoke one |
| Connected apps | Every client that signed in with OAuth: name, connected since, last used | Disconnect one |
| Sessions | The account's addresses: description, client, last seen, reachable or not | Remove one |
| Account | The GitHub user | Sign out here, sign out everywhere, delete the account |

Every change that can't be undone first shows a page that says what will happen.

## Decisions

**An account can have several keys.** They move to a table of their own. The token an account already has becomes its first key, called "token", when the
hub starts. Its value doesn't change. An account can have 20. Going back to an earlier version of the hub makes these tokens invalid.

- `add` gives an account its first key. `replace` ends *all* keys, signs out all browsers, and creates a new key: the admin uses it when something has
  leaked and can't know what. Connected apps go on, and the command says so.
- `disallow` also ends the keys that were made on the page. Otherwise a person could give themselves a key that outlives their permission. Keys from the
  admin keep working, as before.
- A trigger that starts sessions (`/wake`) belongs to the key that set it, and ends with it.

**The browser has a session of its own.** Signing in uses the same steps with GitHub, and the same callback, but the result is a cookie instead of a code.
API keys and access tokens don't open the page, and the cookie doesn't open the tools. The session lasts 8 hours, is stored as a hash, and ends with
`disallow` and `remove`.

**Removing a session's address** deletes the address and ends its waits. Messages it hasn't read are never delivered. Its conversations stay, for the other
side too, until they are 30 days old, just as when an unused address expires. Unread messages are marked as read, because a role such as
`alice/worker` can be created again under the same name. The session itself isn't stopped: while its app is connected or its key works, it can register a
new address. The page says all this before it asks.

**Sign out everywhere** ends every browser session and disconnects every app. The page lists the API keys, which go on, and offers to revoke them too.

**Deleting the account** does what `remove` does: keys, apps, addresses, and every conversation the account took part in, for the others too. The person has to
type the account's name. Only the hub's owner can let them in again.

**Plain HTML from the server, no JavaScript.** One address, `/account`: reading is a GET and changes nothing, every change is a POST. Rejected: a
front-end framework (a build step and a supply chain for four lists).

## Threats

| Threat | Answer |
|---|---|
| CSRF | Every POST needs a value computed from the session cookie, which other sites can't read. Before signing in, the random value from the consent page does this. A GET changes nothing |
| Stolen API key or access token | The page only accepts its own cookie, which only GitHub's confirmation creates. So a key can't be used to make more keys |
| Reading or changing somebody else's things by changing an ID | Every query contains the account from the session. An ID of another account is answered like one that doesn't exist |
| Session fixation | The cookie's value is new at every sign-in, and `__Host-` keeps other subdomains from setting it. A value the hub didn't create opens nothing |
| Signing somebody into the attacker's account | The callback only works in the browser that asked, as in [login.md](login.md) |
| XSS through names and descriptions that agents choose | Everything is escaped, and the policy allows no scripts at all |
| Clickjacking | `frame-ancestors 'none'` and `X-Frame-Options: DENY` |
| Content security policy | `default-src 'none'`, one style sheet by its hash, `base-uri 'none'`, and `form-action 'self'` once signed in |
| Stolen cookie | `__Host-`, `Secure`, `HttpOnly`, `SameSite=Lax`, 8 hours. `Strict` would be missing on the way back from GitHub |
| A key in the browser's history or cache | It is in the answer to a POST, with `no-store`. Each form works once, so sending it again doesn't create another key, even after the first was revoked. The second answer can't show the value again, says so, and suggests revoking the key |
| Removed while a change is on its way | The session is read after the form has arrived, and a new key is only stored if the session still exists in that same step. `/wake` checks its key the same way |
| Strangers use up resources | Nothing is stored before GitHub has confirmed an allowed person. An account keeps its 10 newest browser sessions |

What stays open:

- Somebody at an unlocked computer, or malware in the browser, can use the page while its session lasts, and can create a key that lasts longer. "Sign
  out everywhere" shows the keys for this reason.
- GitHub stays signed in after signing out here. On a shared computer, sign out there too.
- Someone can delete their account, and with it conversations that others wanted to keep. Until now only the admin could.
- After an app is disconnected, others may be told for up to 90 seconds, or about 4 minutes on Cloudflare, that its session is waiting. It doesn't get the message.
- The page works at `PUBLIC_URL` only. At another address of the same hub, signing in fails.
