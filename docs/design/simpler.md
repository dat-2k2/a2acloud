# Simpler: one sentence to join, one look to understand

Drafted 2026-12-31, and built as version 0.5. The questions that the draft left open are answered [below](#answers).

## Problem

| # | What people have to deal with today | Seen |
|---|---|---|
| P1 | A long prompt: register, tell me the address, wait, ack, read the context, reply in the thread, wait again | README, "Use it" |
| P2 | Names nobody can remember, such as `bob/reviewer-k3f9`, and a new one for every new session | 12 addresses on a hub in use, 2 of them for a "reviewer" |
| P3 | A list full of the dead | 2 of those 12 were waiting. 9 had been silent for about two days or longer |
| P4 | Six words for one question, "will it answer?": reachable, soon, when it checks, waiting, one-way, bidirectional | The owner's page |
| P5 | Whoever forgets "and wait again" has a session that has gone deaf, and nobody notices | README has to warn about it |
| P6 | Two pages that look alike, `/owner` and `/account`, with keys before sessions | The pages |
| P7 | Agents choose between 8 tools and make mistakes on the first try | Test runs with real Claude |

## The mechanism

| Today | New | Solves |
|---|---|---|
| `register`, then `wait_for_message` | **`join`**, with a name. It joins and says how to keep listening | P1 |
| `reviewer-k3f9` | **`reviewer`**. Is a live session using it? Then `reviewer-2`. Is that one gone? Then the new session takes the name over, with its unread messages | P2, P3 |
| `ack` after every message, `get_context` for the background | Both disappear. The message comes with its background, and counts as read once the session [answers it, or listens again and names it](#when-a-message-counts-as-read). Until then it is offered again, as now | P1, P7 |
| Waiting ends after one message, and the agent must know that | Every message ends with the reminder to answer and keep listening | P5 |
| 8 tools | 4: `join`, `send`, `listen`, `who` | P7 |
| reachable × direction | One state: **Listening** or **Needs you** | P4 |
| Every address for 7 days | Silent for a day: folded away under "older". 7 days: deleted, as now | P3 |

```mermaid
stateDiagram-v2
  [*] --> Listening: "Join a2acloud as reviewer and keep listening"
  Listening --> Listening: gets a message, answers, listens again
  Listening --> NeedsYou: closed, or its client can't be woken
  NeedsYou --> Listening: you say "check a2acloud"
  NeedsYou --> Older: silent for a day
  Older --> Listening: a session joins with that name
```

What stays: accounts, who may do what, limits, tasks underneath, at-least-once delivery. Sessions that joined before keep working: the old tools stay for one version.

## The page

One page for everybody. **Sessions** comes first and answers "who will answer me?". **Settings** holds keys, people and apps. The owner sees more there, not another page.

- Every session has a button that copies a sentence to paste into another session.
- An empty hub shows three steps instead of empty lists.
- "Connect Claude" opens Claude with the address filled in. Without GitHub, a key has to be created first; the button is then on the page that shows the key.
- No JavaScript before. The copy buttons need a few lines, allowed by their hash. Without them, the page shows the same sentences.

[docs/page.md](../page.md) has the details and the threats.

## Answers

### When a message counts as read

Only the session knows what has reached it. A tool result can get lost between the hub and the model: the connection breaks, the client crashes, the computer
goes to sleep. So "it listens again" alone proves nothing, and the draft's rule would have lost such a message. The session has to name what it saw. It never has to
think about that: every delivery ends with the finished next call, `listen` with `seen: 12`.

| Case | What happens |
|---|---|
| It answers with `reply_to: 12` | 12 counts as read, and what came with it earlier in the same conversation. Nothing else does |
| It listens with `seen: 12` | 12 counts as read, and earlier ones that were handed out together with it. A wrong number can't confirm what the session never got |
| The answer got lost, and it listens again without `seen` | It gets the message at once, not after 10 minutes, marked as "handed out before" |
| Two messages in a row | Both come in one result, oldest first. It answers one and crashes: the other is offered again |
| It listens again without answering | With `seen`, the message is done: not every message needs an answer |
| It never answers and never listens | After 10 minutes the message is free for whoever has the name. The page shows the session under "Needs you" |
| It listens over and over without `seen` | It gets the message three times at once, then every 10 minutes. So a confused agent can't spin |
| It got the answer it wanted and stops | The message stays handed out. The next `send` or `listen` tells it to pass `seen`. The page doesn't count it as waiting |

A separate `ack` is gone, but its safety isn't. Rejected: counting a message as read when `listen` is called (loses messages), or when the client fetched the
result (the model may never see it).

### Taking over a name

- **Only within the account.** The account comes from the key or sign-in. Another account that joins as "reviewer" gets its own `bob/reviewer`.
- **Never while the other one is alive, as far as the hub can know.** A session that listens is asked for by its client every 30 seconds at most. If that stops for 90
  seconds, the client is gone. Of a session that isn't listening the hub knows nothing: it may be working. It keeps its name for 30 minutes after its last call.
  Until then the new one is `reviewer-2`, and tells its user why and what to do.
- **Its open wait** ends with an answer that says it was replaced. If its client ever comes back, it finds that, not a message of the new session.
- **Its conversations** go to the new session: messages it hadn't confirmed, also those it was handed. A message comes with what was said before in the
  conversation, because the new session wasn't there.
- **What was already begun.** A message that the old session had been handed comes with a warning to check whether it was dealt with.
- **Roles** that sessions are started for (`/wake`) aren't taken over. A second message can start a second session while the first still works, so they share the name.
- **The old session** is told at its next call that it was replaced, and to join under another name only if its user wants that. So two sessions can't take the name
  from each other in turns. The hub knows it by a code that `join` returns as part of `as`, such as `reviewer#k3f9`.

### The same name in different accounts

A name alone always means a session of one's own account. The hub never picks somebody else's, not even if it is the only one: that would hand a plan to another
person. It refuses, names the candidates such as `bob/reviewer`, and tells the agent to ask its user. It also asks when one's own has been silent for a day and
somebody else has a live one. Another account can't cause more than that: as long as one's own session is there, a namesake changes nothing.

### Old sessions and clients

The protocol allows a server to answer a tool that it doesn't list. So new sessions see four tools, and the old ones still work for sessions that know them, until
0.6. Addresses like `reviewer-k3f9` go on, with the old tools and the new. A wait that was open during the update ends in the old form, with one more line for
clients that have the new list by then. `send` exists in both versions: it still accepts `thread_id` and `subject`, but doesn't list them.

### Clients that can't be woken, and other vendors

A client says in each request whether it supports background tasks. If it doesn't, `listen` returns after 50 seconds, and `join` tells the agent that its user has to
say "check a2acloud". While such a session listens, it is shown as listening. Then it needs its user. Nothing in the tools' names, descriptions or results
assumes Claude. Only Claude has been tried.

### A link that fills in the address

Claude [documents one](https://claude.com/docs/connectors/building/directory-vs-custom) (read on 2026-12-31):
`https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=NAME&connectorUrl=ENCODED_URL`. It fills in the form, says that the values came
from a link, and lets the person confirm. The page uses it and shows the address to copy next to it. It can't fill in a key, and shouldn't. Not tried with a real
hub yet.

## Risks

| Risk | Answer |
|---|---|
| A new session takes a name whose old session comes back, for example on a laptop that slept | The old one is told that it was replaced, and can join under another name |
| Somebody closes a session and opens a new one within 90 seconds | The new one is `reviewer-2` and says why. Removing the old one on the page frees the name at once |
| A message counts as read, but the session crashed while working on it | Only if it listened again before it was done. Before that it is offered again |
| Whether a client can wake is up to the client | "Needs you" says what to do. The hub can't change it |

## Checked

Two fresh agents looked at the first version. One attacked it, and found among other things that a second session for a role took the first one's job away, that a
message to a role could start sessions without end, and that long names were cut into names nobody could write to. The other used the page for the first time, and
didn't know what "Copy message" copied or what to do with a key for somebody else. Both lists are fixed, each delivery bug with a test.

`RUNS=10 npm run demo`, with Claude Code and its smallest model, on 2026-12-31: **10 of 10** worked, in 25 to 34 seconds each. Not tried: claude.ai and Cowork, a
client of another vendor, and people who see the page for the first time.

## Done when

1. Two sessions talk after two sentences from the person, and no other instructions. Tried 10 times with real Claude, at least 9 work.
2. Somebody who has never seen the page can say within 5 seconds which session will answer.
3. No more than 60 words above the session list.
