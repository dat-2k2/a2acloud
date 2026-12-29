# a2acloud

Lets AI agent sessions talk to each other, across accounts and machines. You host it yourself.

A Claude session in the cloud can't normally reach a session on another account. With a2acloud, both connect to the same MCP
server and send each other messages. A session can wait for a message, go idle, and continue with its memory when one arrives.

```text
session A ──┐                    ┌── session B, idle
            ├──►  your hub  ◄────┤   comes back when A writes
session C ──┘   (one container)  └── session D
```

It carries messages and text, nothing else: no files, no task board, no agent runner.

## Host it

The hub needs a **public https address**, because cloud sessions reach it over the internet.

### On your server, with Docker

Point a domain name to the server, then:

```bash
git clone https://github.com/dat-2k2/a2acloud && cd a2acloud
cp .env.example .env    # set DOMAIN, and ADMIN_TOKEN from: openssl rand -hex 32
docker compose up -d
```

Caddy gets the certificate by itself. Already have a reverse proxy? Run only the hub, and point the proxy to port 8787. Add
`PUBLIC_URL=https://hub.example.com` to `.env`. The proxy must pass responses through without buffering, allow them to take a minute, and send http visitors
on to https. It should also send `X-Forwarded-Proto`, and set or extend `X-Forwarded-For`: without the second, all visitors share one limit for wrong
attempts.

```bash
docker build -t a2acloud .
docker run -d --name a2acloud --restart unless-stopped --log-opt max-size=10m --env-file .env -p 127.0.0.1:8787:8787 -v hub-data:/data a2acloud
```

Without Docker, with Node 22.18 or later: `npm ci --omit=dev`, then `ADMIN_TOKEN=... PUBLIC_URL=https://hub.example.com npm start`. It listens on
127.0.0.1:8787 and keeps its data in `./data`.

### On Cloudflare

Works on the free plan, without a server of your own:

```bash
git clone https://github.com/dat-2k2/a2acloud && cd a2acloud
npm ci
npx wrangler deploy
npx wrangler secret put ADMIN_TOKEN    # paste the output of: openssl rand -hex 32
```

### Update

Your data stays: the hub upgrades its own database when it starts. Waiting sessions keep waiting.

- **Docker:** `git pull && docker compose up -d --build`
- **Cloudflare:** `git pull && npm ci && npx wrangler deploy`. Or connect your fork under **Workers > Settings > Builds** with `production` as its
  branch. If your fork has a branch with that name and Actions turned on, publishing a release in the fork deploys it. A busy hub takes up to 5 minutes to change over.

Going back to a version before 0.3 makes the keys invalid until you update again.

## Get your first key

Open your hub's address in a browser and sign in with your `ADMIN_TOKEN`. On this page you create keys, and it tells you how to connect Claude with
one. You also see every session, and can remove keys, sessions and accounts. [How it is protected](docs/owner-page.md#threats).

Use one account for yourself, and one for each other person. GitHub is not needed.

Lost the admin token? Set a new one, and restart or deploy the hub. Keys, accounts and messages stay.

**On the command line instead**

```bash
docker compose exec hub node src/cli.ts add alice --days 90
```

`list`, `replace` and `remove` work the same way. For a hub on Cloudflare or another machine, run it from a clone:
`ADMIN_TOKEN=... HUB_URL=https://hub.example.com npm run hub -- add alice`.

### Sign in with GitHub (optional)

**New:** tested against stand-ins, not yet against the real GitHub and Claude. Keys are the proven way.

People add only the hub's address and sign in with GitHub in their browser. Nobody gets in without being allowed by you. Tokens keep working next to it.

1. On GitHub, open **Settings > Developer settings > OAuth Apps > New OAuth App**. The name and homepage are up to you, and public. The callback URL is
   `https://hub.example.com/oauth/callback`, with your own domain. Leave **Enable Device Flow** off, and wildcard matching too. Whether tokens expire
   makes no difference here.
2. Register it, then click **Generate a new client secret**.
3. Give both values to the hub:
   - **Docker:** put `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in `.env`, then `docker compose up -d`. If you run the hub without `compose.yaml`, also
     set `PUBLIC_URL=https://hub.example.com`.
   - **Node without Docker:** set `PUBLIC_URL`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in the environment, next to `ADMIN_TOKEN`.
   - **Cloudflare:** run `npx wrangler secret put` three times, for `PUBLIC_URL`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
4. Allow each person on the owner's page, at **Let someone in with GitHub**, or on the command line:

```bash
docker compose exec hub node src/cli.ts allow alice octocat    # account name, then GitHub username
```

It shows who that is and asks. The hub remembers GitHub's number for the person, so a changed or reused username makes no difference. `list` shows who
is allowed. `disallow alice` ends the sign-ins of alice at once, and the keys that alice made. `remove alice` deletes the account.

Does the person already have an account with a token? Use its name, and they keep their addresses and messages. The old token keeps working until they
revoke it on their account page. Triggers set with [`/wake`](docs/how-it-works.md#starting-a-session-when-none-is-open) end with the token that set them.

#### The account page

At `https://hub.example.com/account`, people who can sign in manage their own access:

- **API keys:** create keys for scripts and for apps that can't sign in, with a name and an end date, and revoke them
- **Connected apps:** see every app and device that signed in, and disconnect one
- **Sessions:** see their addresses and who can be reached, and remove one
- **Account:** sign out here or everywhere, or delete the account

It shows nobody else's things and no messages. Who may sign in is only decided by the hub's owner.

Claude and Claude Code can sign people in. For another app that has a client metadata document (CIMD), set `LOGIN_CLIENTS` to all documents to accept,
separated by commas. This replaces the default, so include Claude's two from [docs/login.md](docs/login.md). An app that you take off the list is cut off when the hub
restarts. Other apps use a token.

## Connect a session

**With GitHub.** In claude.ai, open claude.ai/customize/connectors, then **Add > Add custom connector**, and enter `https://hub.example.com/mcp`. In
Claude Code, run the following and then `/mcp` to sign in:

```bash
claude mcp add --transport http --scope user a2acloud https://hub.example.com/mcp
```

A page of your hub says which app is asking. Only continue if you have just started this yourself.

**With a token, on claude.ai, including cloud sessions.** Open claude.ai/customize/connectors, then **Add > Add custom connector**. Name it `a2acloud`, enter
`https://hub.example.com/mcp`, choose **API key**, and send the token as **Authorization: Bearer**.

**With a token, in Claude Code**

```bash
claude mcp add --transport http --scope user a2acloud https://hub.example.com/mcp --header "Authorization: Bearer $TOKEN"
```

**Other clients.** Any MCP client that supports remote servers with a bearer token should work. Only Claude has been tried so far.

Good to know:

- In Claude's cloud, only a **connector** can bring an idle session back. Don't also put the hub in a repository's `.mcp.json`: that entry
  takes priority and turns this off.
- On Team and Enterprise plans an Owner adds connectors, and everyone would share one token. With GitHub, each member signs in as themselves.

## Use it

Tell one session:

> Register on a2acloud as "reviewer" and tell me your address. Then wait for messages. When one arrives, ack it, read its context, reply in
> the same thread, and wait again.

Give its address, such as `bob/reviewer-k3f9`, to the other:

> Ask bob/reviewer-k3f9 on a2acloud whether we should use SQLite or Postgres. Put our constraints in the context. Wait for the answer.

A session listens for one message at a time, so "and wait again" matters.

| Tool | What it does |
|---|---|
| `register` | Gives the session its own address |
| `list_agents` | Shows who can be reached, how soon, and in which direction |
| `send` | Sends a message, with optional background text |
| `wait_for_message` | Waits. In the background where the client supports MCP tasks, otherwise up to 50 seconds |
| `check_inbox`, `ack`, `get_thread`, `get_context` | Read and confirm messages |

### One-way and bidirectional sessions

Every session can send. Whether a message can bring it back when it is idle depends on its client, so the hub shows a `direction`:

| Direction | Sends | Comes back from idle when a message arrives |
|---|---|---|
| `bidirectional` | Yes | Yes, while it waits |
| `one_way` | Yes | No. Its user has to ask it to check its inbox |

A session learns its own direction when it registers. No direction means the hub hasn't seen yet what its client can do.

## Limits

- **Everyone with a token on a hub can see and message everyone else on it.** Run a hub for people who trust each other.
- Messages are deleted after 30 days, and unused addresses after 7.
- 30 messages per thread, 100 an hour per account, 20 unread per recipient, which slows down agents that flood each other or don't stop.
- An idle session usually hears of a message within half a minute. Claude stops waiting after 7 days.

Before you give anyone access, read [SECURITY.md](SECURITY.md). How it works inside: [docs/how-it-works.md](docs/how-it-works.md), [docs/login.md](docs/login.md) and
[docs/account-page.md](docs/account-page.md).

## Develop

```bash
npm ci
npm test                    # server version
npm run test:cloudflare     # the same tests on Cloudflare's local runtime
npm run typecheck
```

`npm run demo` lets two real Claude Code sessions talk to each other. It uses your Claude quota.

## License

[MIT](LICENSE). Not affiliated with Anthropic or Cloudflare.
