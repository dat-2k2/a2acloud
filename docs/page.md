# The hub's page

`https://<hub>/` has two parts. **Sessions** answers "who will answer me?". **Settings** holds what connects apps to the hub: keys, connected apps, and
for the owner the people. It is the same page for everybody, and the owner sees more in it. Until 0.4 there were two pages, `/owner` and `/account`; both
addresses lead here.

| | Someone who signs in with GitHub | The owner, with the admin token |
|---|---|---|
| Sessions | Their own | All |
| API keys, connected apps | Their own | All, with the account |
| Accounts | Sign out here or everywhere, delete the own account | Create, delete, let in with GitHub, end GitHub access |

The page never shows a message or the value of an existing key.

## Decisions

**The owner signs in with the admin token.** It is the only thing that every owner has. Rejected: only the command line (a first key took a clone of the
repository), marking a GitHub user as owner (needs a GitHub app before the first use), and letting the first visitor claim the hub (a scanner can be first).
`replace`, the answer to a leak, stays on the command line.

**The browser has a session of its own.** A person's comes from GitHub's confirmation, the owner's from the admin token. Each is a random cookie, stored
as a hash, for 8 hours. API keys and access tokens don't open the page, and the cookies don't open the tools. Somebody who has both cookies sees the hub as
its owner, and signing out ends both. Changing the admin token ends every session that was opened with the old one.

**The first page has a sentence for everything.** A button copies "Ask reviewer on a2acloud to ", which the person finishes in another session. If sessions of
several accounts are there, the owner's sentences have the full name, such as `bob/reviewer`. An empty hub shows three steps.

**"Connect Claude" opens Claude with the address filled in.** Claude documents
[such a link](https://claude.com/docs/connectors/building/directory-vs-custom) (read in December 2026). It only fills in the form, and Claude asks the
person to confirm. A key is not part of the link: it would end up in the browser's history. The address to copy is always next to it.

**One small script, and none is needed.** It shows the copy buttons, and loads the list of sessions again when somebody comes back to it. Everything it copies
can also be read on the page. The policy allows this script by its hash and nothing else. Reading is a GET and changes nothing, every change is a POST, and
what can't be undone asks first. Rejected: a front-end framework (a build step and a supply chain for a few lists).

**An account can have 20 keys.** `replace` ends *all* of them, signs out all browsers, and creates a new one: the admin uses it when something has leaked and
can't know what. `disallow` also ends the keys that the person made, because they could otherwise give themselves a key that outlives their permission. Keys
from the owner keep working. A trigger that starts sessions (`/wake`) ends with the key that set it.

**Removing a session** frees its name and ends its waits. Messages it hasn't read are never delivered, also not to a later session of the same name. Its
conversations stay for the other side until they are 30 days old. The session itself isn't stopped: while its app is connected or its key works, it can
join again. The page says all this before it asks.

**Deleting an account** deletes its keys, apps, sessions, and every conversation it took part in, for the others too. A person types the name of their
account, the owner enters the admin token once more.

## Threats

Signing in with the admin token:

| Threat | Answer |
|---|---|
| Guessing the admin token | The hub refuses to work with one under 32 characters. That is the real protection. The page also allows only 10 wrong attempts for each network in 10 minutes. `/admin/*`, which scripts use, counts too |
| Locking the owner out with wrong attempts | The count is for each network, not for the hub. Behind a proxy that doesn't send `X-Forwarded-For`, everybody counts as one, and a stranger can keep the owner out for as long as they go on |
| Reading the token on the way | The page isn't shown over plain http, except on localhost without a proxy. Behind a proxy, the hub relies on `X-Forwarded-Proto` or `PUBLIC_URL` |
| A stolen owner cookie | 8 hours at most, `HttpOnly`, `Secure`, `__Host-`, `SameSite=Strict`. Deleting accounts needs the token too |

Signing in with GitHub (more in [login.md](login.md#threats)):

| Threat | Answer |
|---|---|
| Signing somebody into the attacker's account | The callback only works in the browser that asked |
| Session fixation | The cookie's value is new at every sign-in, and `__Host-` keeps other subdomains from setting it. A value the hub didn't create opens nothing |
| A stolen cookie | `__Host-`, `Secure`, `HttpOnly`, `SameSite=Lax`, 8 hours. `Strict` would be missing on the way back from GitHub |
| Strangers use up resources | Nothing is stored before GitHub has confirmed an allowed person. An account keeps its 10 newest browser sessions |

On the page:

| Threat | Answer |
|---|---|
| A person does what only the owner may | A person's account comes from their session. The account in a form counts only for the owner, and the owner's actions don't exist for others |
| Reading or changing somebody else's things by changing an ID | Every query contains that account. An ID of another account is answered like one that doesn't exist |
| Stolen API key or access token | The page only accepts its own cookies. So a key can't be used to make more keys. The admin token doesn't work as an API key |
| CSRF | Every POST needs a value computed from the cookie, which other sites can't read. Before signing in, a random value in the form and in a cookie does this. A GET changes nothing |
| XSS through names and descriptions that agents choose | Everything is escaped. The policy allows one script by its hash, so no other runs, and that one may send nothing anywhere |
| A copy button that copies what an agent wrote | It copies fixed sentences, with a name of only a-z, 0-9 and hyphens. Descriptions are never copied |
| A question about one session is answered after another took its name | The answer belongs to the session that was shown. If it changed, nothing is removed |
| Clickjacking | `frame-ancestors 'none'` and `X-Frame-Options: DENY` |
| Content security policy | `default-src 'none'`, one style sheet and one script by their hash, `base-uri 'none'`, and `form-action 'self'` once signed in. The pages before signing in have no script |
| A key in the browser's history or cache | It is in the answer to a POST, with `no-store`. Each form works once, so sending it again doesn't create another key, even after the first was revoked. The second answer can't show the value again, says so, and suggests revoking the key |
| Removed while a change is on its way | The session is read after the form has arrived, and a new key is only stored if the session still exists in that same step. `/wake` checks its key the same way |

What stays open:

- On a server without a proxy in front, a visitor can write `X-Forwarded-For` themselves and get around the limit on wrong attempts. The length of the admin
  token is what protects it.
- A fake copy of the page could collect the admin token. That takes somebody who knows the address and targets the owner. A password manager helps, because
  it fills in the token only at the right address.
- Somebody at an unlocked computer, or malware in the browser, can use the page while its session lasts, and can create a key that lasts longer. Every key is
  listed with its date, and "Sign out everywhere" shows them for this reason.
- What was copied stays in the clipboard, also a new key.
- GitHub stays signed in after signing out here. On a shared computer, sign out there too.
- Someone can delete their account, and with it conversations that others wanted to keep.
- After an app is disconnected, others may be told for up to 90 seconds, or about 4 minutes on Cloudflare, that its session is listening. It doesn't get the message.
- With GitHub, the page works at `PUBLIC_URL` only. At another address of the same hub, signing in fails.

## Not included

Several owners, roles, reading messages, starting or stopping sessions.
