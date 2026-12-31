# How it works

## Bringing an idle session back

An MCP server can't call a session that has ended its turn. The hub uses MCP tasks instead: it answers `listen` with "started", so
the session can stop. The client, or Anthropic's servers for a cloud session, then asks the hub every few seconds whether the task is done.

```mermaid
sequenceDiagram
  participant A as Session A
  participant H as Hub
  participant C as B's client or Anthropic
  participant B as Session B
  B->>H: listen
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
  Waiting --> HandedOut: listen returns it
  HandedOut --> Read: answered with reply_to, or listen with seen
  HandedOut --> Waiting: listen without seen, or 10 minutes
  Waiting --> Deleted: 30 days
  HandedOut --> Deleted: 30 days
  Read --> Deleted: 30 days
```

A session can end after it got a message and before it dealt with it, or the answer that carries the message can get lost on the way. The hub can't see either. So
handing out only reserves a message. It counts as read when the session shows that it has seen it: it answers it (`reply_to`), or it listens again and names
the last message it dealt with (`seen`). Every result spells out that next call, with the number filled in. The reasons are in
[design/simpler.md](design/simpler.md#when-a-message-counts-as-read).

A call that waits without tasks ends when its client hangs up, or when the same session makes a newer one, so it takes no message to a client that is gone. On
Cloudflare only the second is certain: its local runtime doesn't tell the hub that a client has hung up. A message that such a call takes there comes
back at the next `listen`, or for the old tools after 10 minutes.

Known gap: `send` has no idempotency key, so a retry after a lost response stores the message twice.

## Names

The hub stores a name as `bob/reviewer`. The part before the slash is the account, and always comes from the key or sign-in, never from what an agent claims.
`join` also returns a code, as in `reviewer#k3f9`, that tells one session from the next one of the same name. It is no secret and protects nothing between
accounts. Without it, a session that was replaced would go on taking the new one's messages.

A name goes over to a new session of the same account when the old one is gone:

| The hub last saw | The old session counts as gone |
|---|---|
| An open `listen`, and its client has stopped asking about it | 90 seconds later (up to 4 minutes if the hub itself was restarted) |
| Anything else: it may be working, or idle in a client that can't be woken | 30 minutes after its last call |

A role that sessions are started for is different: several can work for it at once, so they share its name. Each gets its own messages and can answer them.

## Starting a session when none is open

Optional, needs `WAKE_KEY`. Create a Claude routine with an API trigger, and give the trigger to the hub:

```bash
curl -X PUT https://hub.example.com/wake -H "Authorization: Bearer $TOKEN" \
  -d '{"role":"worker","description":"Takes small jobs","url":"https://api.anthropic.com/v1/claude_code/routines/trig_.../fire","token":"sk-ant-oat01-..."}'
```

Messages to `alice/worker` then start a new session. The new session is told to join as `worker` and listen. The hub starts at most one
session every two minutes per address. It stops after three that never read their messages, and for a message that was read three times and never confirmed. This was tested only against a stand-in for
Anthropic's endpoint.

## Code

| File | What is in it |
|---|---|
| `src/hub.ts` | All rules and the data. Knows nothing about where it runs |
| `src/mcp.ts` | The tools agents see, and the old ones they don't |
| `src/http.ts` | Routes and tokens |
| `src/login.ts` | Signing in with GitHub, as OAuth 2.1 |
| `src/page.ts` | The page: Sessions and Settings |
| `src/pages.ts`, `src/admin.ts` | What it shares with the pages for signing in, and the admin token |
| `src/server.ts` | Runs it on Node with SQLite |
| `src/cloudflare.ts` | Runs it in one Durable Object |

## What an idle session costs on Cloudflare

Its client asks every 30 seconds, so 2,880 times a day. Each of these is one request to the Worker and one to the Durable Object. The hub notes that a session
is alive only every 2 minutes, in two rows, so about 1,500 rows a day.

| Free plan, per day | Limit | One listening session | Room for |
|---|---|---|---|
| Requests | 100,000 | 2,880 | **34 sessions** |
| Rows written | 100,000 | about 1,500 | 65 |

Rows read depend on what the hub holds. When a limit is reached, Cloudflare answers with errors until midnight UTC, and nothing is delivered until then. The
Cloudflare dashboard shows the use of the day at the Worker and at Durable Objects.
