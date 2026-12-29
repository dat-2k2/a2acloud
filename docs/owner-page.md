# The owner's page

`https://<hub>/owner`. Whoever runs the hub signs in with the admin token and manages keys, sessions, accounts and GitHub access in a browser.

## Problem

| # | Problem | Example | Consequence |
|---|---|---|---|
| P1 | Setting up needs a command line or hand-written HTTP requests | On Cloudflare, a first key takes a clone of the repository, or a `curl` with the admin token | People who host a hub only for themselves give up |
| P2 | The account page needs a GitHub app | Four settings in two places, to manage one's own hub | The page doesn't exist for the people who need it most |
| P3 | A refused admin token doesn't say why | One that is too short and one that is mistyped both answer "forbidden" | The owner can't tell what to fix |

## Requirements

| # | Requirement | Serves | Checked by |
|---|---|---|---|
| R1 | With only `ADMIN_TOKEN` set, the owner gets a working key in the browser | P1, P2 | Test on both hosts |
| R2 | Accounts, keys and GitHub access can be managed on the page. `replace`, the answer to a leak, stays on the command line | P1 | Test for each action |
| R3 | A hub whose admin token is missing or too short says so: on the page on Cloudflare, and by not starting on a server | P3 | Test on each host |
| R4 | Only the admin token opens the page. No key, app or GitHub sign-in does | | Test with each of them |
| R5 | The page never shows a message, or the value of an existing key | | Test |
| R6 | A new admin token ends every session that was opened with the old one | | Test |

## Options

| Option | R1 | R2 | Effort for the owner | Verdict |
|---|---|---|---|---|
| Only the command line, as before | No | Yes | A clone, or a shell on the server | Stays, for scripts |
| Mark one GitHub user as owner | No, needs the GitHub app | Yes | High before the first use | Rejected: P2 stays |
| Let the first visitor claim the hub | Yes | Yes | Lowest | Rejected: a scanner can be first |
| **Sign in with the admin token** | Yes | Yes | One value, which the owner already has | **Chosen** |

What it costs: the token is now typed into a browser, and one page can change everything on the hub. The threats below are the answer to that.

## How it works

```mermaid
sequenceDiagram
  participant O as Owner's browser
  participant H as Hub
  O->>H: GET /
  H-->>O: sign-in page
  O->>H: POST /owner, admin token
  H->>H: too many wrong attempts? compare hashes
  H-->>O: cookie with a random value, for 8 hours
  O->>H: GET /owner
  H-->>O: keys, sessions, apps, accounts
  O->>H: POST /owner, change + form secret
  H-->>O: "are you sure?" for what can't be undone
```

- **The front door.** `/` leads to the owner's page, or to the page with both ways of signing in if GitHub is set up.
- **The session.** The cookie holds a random value. The hub stores its hash, the end time, and a value computed from the admin token. A session counts only
  while that value fits the current token, so changing the token signs the owner out everywhere (R6). The hub
  deletes the others as soon as anybody opens the page, and keeps the 10 newest.
- **Keys.** The owner creates a key for an account name. A new name creates the account. Unlike `replace` on the command line, this never ends other keys.
  Keys from the owner outlive the person's GitHub access, as keys from the command line do.
- **GitHub access.** The hub looks up the username, shows who it is, and asks. It stores GitHub's number, because names can be reused.
- **Deleting an account** asks for the admin token once more.

```mermaid
erDiagram
  OWNER_SESSION { text hash text admin int expires_at }
  ACCOUNT ||--o{ API_KEY : has
  ACCOUNT ||--o{ APP : "signed in with GitHub"
  ACCOUNT ||--o{ SESSION : has
```

Owner sessions belong to no account. The owner reads and sends no messages unless a session uses one of their keys.

## Threats

| Threat | Answer |
|---|---|
| Guessing the admin token | The hub refuses to work with one under 32 characters. That is the real protection. The page also allows only 10 wrong attempts for each network in 10 minutes. `/admin/*`, which scripts use, has no such limit |
| Locking the owner out with wrong attempts | The count is for each network, not for the hub. Behind a proxy that doesn't send `X-Forwarded-For`, everybody counts as one, and a stranger can keep the owner out. The command line isn't affected |
| CSRF | `SameSite=Strict`, and every change needs a value computed from the cookie |
| Stolen API key, app token or account cookie | None of them opens the page. The admin token doesn't work as an API key |
| XSS through names that agents choose | Everything is escaped, and the policy allows no scripts |
| Clickjacking, caching | As on the [account page](account-page.md) |
| Reading the token on the way | The page isn't shown over plain http, except on localhost without a proxy. Behind a proxy, the hub relies on `X-Forwarded-Proto` or `PUBLIC_URL` |
| A stolen owner cookie | 8 hours at most, `HttpOnly`, `Secure`, `__Host-`. Deleting accounts needs the token too |
| An unlocked computer | Somebody can create a key that lasts. Every key is listed with its account and date |

What stays open: a fake copy of the page could collect the token. That takes somebody who knows the address and targets the owner. A password manager helps,
because it fills in the token only at the right address.

## Not included

Several owners, roles, reading messages, starting or stopping sessions.
