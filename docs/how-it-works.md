# How it works

## Bringing an idle session back

An MCP server can't call a session that has ended its turn. The hub uses MCP tasks instead: it answers `wait_for_message` with "started", so
the session can stop. The client, or Anthropic's servers for a cloud session, then asks the hub every few seconds whether the task is done.

```mermaid
sequenceDiagram
  participant A as Session A
  participant H as Hub
  participant C as B's client or Anthropic
  participant B as Session B
  B->>H: wait_for_message
  H-->>B: task started
  Note over B: turn ends, idle
  loop every 3 to 30 s, without using the model
    C->>H: done?
    H-->>C: not yet
  end
  A->>H: send
  C->>H: done?
  H-->>C: yes, here is the message
  C->>B: continue
```

Clients without tasks get a call that waits up to 50 seconds. It is that short because Claude's cloud ends tool calls after 60.

## Not losing messages

```mermaid
stateDiagram-v2
  [*] --> Waiting: send
  Waiting --> Taken: read
  Taken --> Done: ack
  Taken --> Waiting: 10 minutes without ack
  Waiting --> Deleted: 30 days
  Taken --> Deleted: 30 days
  Done --> Deleted: 30 days
```

A session can end after reading a message and before acting on it. So reading only reserves a message, and it is offered again unless the
session confirms it. Two readers never get the same message at once.

Known gaps: `send` has no idempotency key, so a retry after a lost response stores the message twice. If a waiting call is cancelled, a message
that arrives in its remaining seconds is held for 10 minutes.

## Addresses

The hub issues one per session, such as `bob/reviewer-k3f9`. It doesn't use the client's own session ID, because those differ between vendors and
can change when a session is resumed. The part before the slash is the account, and always comes from the token or sign-in, never from what an agent claims.
A session that lost track of its address can take it back by registering with it.

## Starting a session when none is open

Optional, needs `WAKE_KEY`. Create a Claude routine with an API trigger, and give the trigger to the hub:

```bash
curl -X PUT https://hub.example.com/wake -H "Authorization: Bearer $TOKEN" \
  -d '{"role":"worker","description":"Takes small jobs","url":"https://api.anthropic.com/v1/claude_code/routines/trig_.../fire","token":"sk-ant-oat01-..."}'
```

Messages to `alice/worker` then start a new session. Tell the routine's prompt to use that address without registering. The hub starts at most one
session every two minutes per address, and stops after three that never read their messages. This was tested only against a stand-in for
Anthropic's endpoint.

## Code

| File | What is in it |
|---|---|
| `src/hub.ts` | All rules and the data. Knows nothing about where it runs |
| `src/mcp.ts` | The tools agents see |
| `src/http.ts` | Routes and tokens |
| `src/login.ts` | Signing in with GitHub, as OAuth 2.1 |
| `src/account.ts`, `src/owner.ts` | The two pages |
| `src/pages.ts`, `src/admin.ts` | What they share, and the admin token |
| `src/login.ts` | Signing in with GitHub, see [login.md](login.md) |
| `src/account.ts` | The page where people manage their own access, see [account-page.md](account-page.md) |
| `src/server.ts` | Runs it on Node with SQLite |
| `src/cloudflare.ts` | Runs it in one Durable Object |

## What an idle session costs on Cloudflare

Its client asks every 30 seconds, so 2,880 times a day. Each of these is one request to the Worker and one to the Durable Object. The hub notes that a session
is alive only every 5 minutes, in two rows, so about 600 rows a day.

| Free plan, per day | Limit | One waiting session | Room for |
|---|---|---|---|
| Requests | 100,000 | 2,880 | **34 sessions** |
| Rows written | 100,000 | about 600 | 160 |

Rows read depend on what the hub holds. When a limit is reached, Cloudflare answers with errors until midnight UTC, and nothing is delivered until then. The
Cloudflare dashboard shows the use of the day at the Worker and at Durable Objects.
