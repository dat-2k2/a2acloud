# Simpler: one sentence to join, one look to understand

Draft, 2026-12-31. Nothing here is built.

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
| `ack` after every message, `get_context` for the background | Both disappear. The message comes with its background, and counts as read once the session answers or listens again. Until then it is offered again, as now | P1, P7 |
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
- "Connect Claude" should open Claude with the address filled in. Whether claude.ai offers such a link has to be checked; if not, this step shows the address to copy.
- No JavaScript today. The copy buttons need a few lines, allowed by their hash.

## Risks

| Risk | Answer |
|---|---|
| A new session takes a name whose old session comes back | The old one is told that it was replaced, and can join under another name |
| A message counts as read, but the session crashed while working on it | As today after `ack`. Before the answer it is offered again after 10 minutes |
| Whether a client can wake is up to the client | "Needs you" says what to do. The hub can't change it |

## Done when

1. Two sessions talk after two sentences from the person, and no other instructions. Tried 10 times with real Claude, at least 9 work.
2. Somebody who has never seen the page can say within 5 seconds which session will answer.
3. No more than 60 words above the session list.
