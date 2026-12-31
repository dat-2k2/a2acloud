# Signing in with GitHub

Optional. Someone adds the hub's URL to Claude, a browser opens, they sign in with GitHub, and they are connected. Without the
GitHub settings the hub behaves as before, and `a2a_` tokens work either way.

## The flow

```mermaid
sequenceDiagram
  participant C as Client (Claude)
  participant B as Browser
  participant H as Hub
  participant G as GitHub
  C->>H: POST /mcp, no token
  H-->>C: 401, where to find the metadata
  C->>H: GET /.well-known/... (two documents)
  C->>B: open /oauth/authorize (client, redirect address, PKCE challenge)
  B->>H: GET /oauth/authorize
  H->>C: fetch the client's metadata document (cached), check the redirect address
  H-->>B: consent page: who asks, and where the answer goes
  B->>H: POST, approved
  H-->>B: sealed cookie, redirect to GitHub (state, PKCE)
  B->>G: sign in
  G-->>B: redirect to /oauth/callback (code, state)
  B->>H: code, state, cookie
  H->>G: exchange the code, ask for the numeric user ID
  Note over H: Is this ID allowed? If not, stop here
  H-->>B: redirect to the client (one-time code)
  B->>C: code
  C->>H: POST /oauth/token (code, PKCE verifier)
  H-->>C: access token (1 hour), refresh token (30 days)
  C->>H: POST /mcp with the access token
```

The hub is both the protected resource and the authorization server. GitHub only answers one question: who is this? Its token is used for
one request and then forgotten. It is never stored, and never given to the client.

## What the clients support

Checked in December 2026.

| Fact | Source |
|---|---|
| A server must publish protected resource metadata (RFC 9728) and authorization server metadata, require PKCE S256, check the audience, rotate refresh tokens of public clients, and match redirect addresses exactly. It should send `iss` | [Spec 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), [security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations) |
| Clients identify themselves with a Client ID Metadata Document (CIMD). Dynamic registration is deprecated | [Client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration) |
| A server that signs people in through a third party must ask for consent for each client first, and set the `state` cookie only after that | [Security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices#confused-deputy-problem) |
| Claude uses CIMD if the metadata has `client_id_metadata_document_supported` and lists `none` as a token endpoint method | [Claude: authentication](https://claude.com/docs/connectors/building/authentication) |
| Callback of claude.ai, Desktop, mobile and Cowork: `https://claude.ai/api/mcp/auth_callback`. Claude Code: `http://localhost:<any port>/callback` or the same on `127.0.0.1` | Same page, and the documents of [claude.ai](https://claude.ai/oauth/mcp-oauth-client-metadata) and [Claude Code](https://claude.ai/oauth/claude-code-client-metadata) |
| Claude refreshes on a 401 and up to 5 minutes before expiry. A dead refresh token must answer `invalid_grant` | Same page |
| Claude Code refreshes on a 401 and repeats the request once. It asks the server to revoke tokens on sign-out | [Claude Code: MCP](https://code.claude.com/docs/en/mcp) |
| GitHub supports PKCE S256 and `state`. Identify users by `id`, never by name | [Authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps), [best practices](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/best-practices-for-creating-an-oauth-app) |

`modelcontextprotocol.io` and `docs.github.com` could not be opened from where this was written. Their text was read from the public repositories
they are built from: `modelcontextprotocol/modelcontextprotocol` at `b01915d` and `github/docs` at `4810584`. The pages of Claude and the two
client documents were read directly.

The older handshake uses the same HTTP rules. Clients that only know dynamic registration, which was the way until version 2025-11-25, can't sign in;
they keep using an `a2a_` token.

## Decisions

**The hub issues its own tokens, and they are opaque.** The specification forbids passing GitHub's on. A signed token (JWT) stays valid until it
expires, but removing someone has to work at once. So each request looks the token up, as with `a2a_` tokens.

**People are allowed one by one, by the hub's owner**, on the [page](page.md) or the command line. `allow alice octocat` looks up the numeric ID and stores that. `disallow alice` ends the
sign-in but keeps the account and its fixed token. `remove alice` deletes the account, as before. One GitHub user belongs to one account. An account
that is linked already must be disallowed first. Because a mistyped name may belong to a stranger, the command shows the person's name, ID and profile, and
asks. Rejected: a list in an environment variable (needs
a restart, two places to look), a GitHub organization or team (needs more permissions, and being in it isn't the admin's decision).

**A token and a sign-in are separate.** An account can have both. `--days` and `replace` are about the token only, `disallow` about sign-ins only, and
both commands say so when the other is left. Keys that a person made on the [page](page.md) end with `disallow` too. `remove` ends everything. Tokens are in a table of their own.

**Half of the settings is an error.** The Node server refuses to start; on Cloudflare the hub logs the problem and signing in stays off. Without the
settings, tokens from earlier sign-ins are refused.

**Two clients are trusted by default: claude.ai and Claude Code.** `LOGIN_CLIENTS` replaces the list with other exact document URLs. Rejected: any
client with an https URL. That lets a stranger register a convincing client, and lets anyone make the hub fetch any address. Dynamic registration
has the same problem, is deprecated, and needs storage that strangers can fill.

**No server-side storage before GitHub has confirmed an allowed person.** The consent form carries the request, and everything is checked again when it
is sent. After approval, the request, `state` and GitHub's PKCE verifier travel in a cookie, encrypted with a key derived from the GitHub client secret. The
cookie is `__Host-`, `Secure`, `HttpOnly` and `SameSite=Lax`, because `Strict` cookies are missing when the person comes back from GitHub. It ends after
10 minutes, is deleted on return, and is named after its `state`, so two sign-ins can run at once.

**Consent is asked every time.** No list of earlier approvals has to be kept, and none can be abused.

**A hand-written authorization server, on top of the MCP SDK's metadata helpers.** No library fits:

| Library | Why not |
|---|---|
| `@cloudflare/workers-oauth-provider` 1.5 | Imports `cloudflare:workers`, so it doesn't load on Node. Stores in KV, which is eventually consistent: a removed person could keep access for a while |
| `@jmondi/oauth2-server` 5.0 | Runs on both. But it checks and revokes a code or refresh token in separate asynchronous calls, so two requests at once can both succeed. It answers a dead refresh token with `invalid_request`; Claude needs `invalid_grant`. No CIMD, `iss` or `resource`: most of what is needed would still be ours |
| `oidc-provider`, `better-auth` | Whole identity systems with their own server framework or database layer |
| `mcpAuthRouter` of the older MCP SDK | Express only, and leaves codes and tokens to the caller |

What remains is one page, three endpoints and two tables. SQL runs synchronously in this hub. Hashes are computed first; then the state is read again and
changed in one step that nothing can interrupt.

**No scopes.** There is one level of access: act as your account. Signing in gives access to `/mcp` only, not to `/wake` or `/admin`.

## A wait that outlives its token

An access token lasts 1 hour and a wait up to 7 days. A wait belongs to the account and its address, not to a token:

1. The client asks every 3 to 30 seconds whether the wait is done. After an hour it gets a 401.
2. It exchanges its refresh token and asks again, for the same wait. A message that arrived meanwhile is still there.
3. Each refresh gives 30 more days, so an idle session never reaches the end.

A call that is already waiting (up to 50 seconds) may finish when its access token expires. It ends at once when its sign-in ends: by `disallow`,
`remove`, signing out, or a copied token.

**A lost answer must not end the session.** Refresh tokens change on every use, as the specification demands. If the answer with the new one gets lost,
the client only has the old one. So an old refresh token still works in two cases:

- *Within 60 seconds*, for requests that crossed. It gives the same new refresh token again, computed from the old one with a random key made for this
  one exchange.
- *Later, if nobody has used the new tokens.* It then gives different ones, and the lost ones stop working.

Any other use of an old or replaced token means that somebody has a copy. The whole sign-in ends, and the person has to sign in again. A thief who
stays unnoticed would have to hit the same 60 seconds as the client at every refresh.

## Threats

| Threat | Answer |
|---|---|
| Open redirect | The redirect address must equal one in the client's document. Only the port of `http://localhost` and loopback addresses may differ. Until client and address are verified, errors are shown on a page and never redirected |
| Code interception | PKCE S256 is required. A code lasts 5 minutes and works once, bound to client and redirect address. Any failed or second use ends the sign-in it belongs to |
| Consent, confused deputy | The hub's own page names the client and its host and shows where the answer goes, before GitHub is involved, every time. It can't be framed, and nothing in a link can answer it |
| A link that somebody else started | The callback needs the encrypted cookie, set only after approval in that same browser, and its `state`. An attacker's callback link or GitHub link fails in the victim's browser |
| CSRF on the consent form | A random value must match in the form and in a `__Host-` cookie, which other sites and subdomains can't set |
| Another program on the computer pretends to be Claude Code | Can't be prevented for `localhost`. The page warns, and shows the address |
| Token replay | Tokens are random, short-lived and stored as SHA-256. Refresh tokens rotate, and reuse ends the sign-in. Https only |
| Token for another service | The hub only accepts tokens it issued itself, for one resource. Another `resource` is refused |
| Changed or reused GitHub username | Only the numeric ID counts. The name is a label |
| Malicious client registration | There is no registration. Only the listed client documents are accepted |
| The hub is made to fetch addresses (SSRF) | It only fetches listed documents, follows no redirects, and limits size and time |
| Strangers use up resources | Nothing is stored for them. Client documents are cached, and the last good copy is used when a client's server is down. One address (or IPv6 network) gets 20 tries at GitHub in 10 minutes, and at most 20 run at once. Bodies are limited to 16 KB. An account keeps its 50 most recently used sign-ins |
| Removed during sign-in, or during a request | The account is checked again in the same step that writes the code or token, and again after a request's body has arrived |
| Forged `Host` header | All addresses come from `PUBLIC_URL`, never from the request |
| Copy of the database | Contains hashes, from which no token can be taken. Together with a refresh token that was used up last, its successor could be computed |

What stays open:

- Whoever controls an allowed GitHub account can sign in, so it should have two-factor authentication.
- Somebody can start connecting in their own app and send an allowed person the link to the hub's page. If that person approves, the code goes to the
  app's own address, and only the app can notice that a different person started. The page warns about such links.
- GitHub gives an OAuth app 2,000 tokens an hour
  ([rate limits](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/rate-limits-for-oauth-apps)). A stranger with many addresses could keep
  people from signing in, but not from staying signed in. The same happens behind a proxy that doesn't say in `X-Forwarded-For` who is calling: everyone
  then shares one limit. Cloudflare's daily request quota can be used up as before.

**Not tested:** the real claude.ai, Claude Code and GitHub. In particular, whether Claude refreshes its token while only a background wait is running, and
whether several Claude Code sessions on one computer share a refreshed token. If they don't within 60 seconds, the hub takes the second one for a
copy, and that person has to sign in again. Also untested is whether claude.ai lets a hub on Cloudflare read the two client documents.

## What the owner has to do

1. On GitHub, open **Settings > Developer settings > OAuth Apps > New OAuth App**. The name and homepage are up to you, and public. The callback URL is
   `https://hub.example.com/oauth/callback`, with your own domain. Leave **Enable Device Flow** off, and wildcard matching too. Whether tokens expire
   makes no difference here.
2. Register it, then click **Generate a new client secret**.
3. Give both values to the hub:
   - **Docker:** put `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in `.env`, then `docker compose up -d`. If you run the hub without `compose.yaml`, also
     set `PUBLIC_URL=https://hub.example.com`.
   - **Node without Docker:** set `PUBLIC_URL`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in the environment, next to `ADMIN_TOKEN`.
   - **Cloudflare:** run `npx wrangler secret put` three times, for `PUBLIC_URL`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
4. Let each person in: on the hub's page, at **Settings > Let someone in with GitHub**, or on the command line:

```bash
docker compose exec hub node src/cli.ts allow alice octocat    # account name, then GitHub username
```

It shows who that is and asks. The hub remembers GitHub's number for the person, so a changed or reused username makes no difference. `list` shows who
is allowed. `disallow alice` ends the sign-ins of alice at once, and the keys that alice made. `remove alice` deletes the account.

Does the person already have an account with a token? Use its name, and they keep their sessions and messages. The old token keeps working until they
revoke it on the hub's page. Triggers set with [`/wake`](how-it-works.md#starting-a-session-when-none-is-open) end with the token that set them.

People then open the hub's address, sign in, and get the steps to connect Claude.

Claude and Claude Code can sign people in. For another app that has a client metadata document (CIMD), set `LOGIN_CLIENTS` to all documents to accept,
separated by commas. This replaces the default, so include Claude's two from [the table above](#what-the-clients-support). An app that you take off the list is cut off when the hub
restarts. Other apps use a token.
