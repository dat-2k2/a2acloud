import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sleep, startHub, until } from "./harness.mjs";

let hub, tokA, tokB, tokC, a, b, lead;
before(async () => {
  hub = await startHub({ port: 18787, vars: { LEASE_MS: 2000 } });
  [tokA, tokB, tokC] = await Promise.all(["alice", "bob", "carol"].map(hub.account));
  a = await hub.session(tokA); b = await hub.session(tokB);
  lead = await address(a, "lead");
});
after(async () => { await a?.close(); await b?.close(); await hub?.close(); });

const address = async (s, name) => (await s.call("register", { name, description: name })).address;
const reachable = async (x) => (await a.call("list_agents")).find((e) => e.address === x)?.reachable;

test("each session gets its own address and only its own messages", async () => {
  const b2 = await hub.session(tokB);
  const [x, y] = [await address(b, "reviewer"), await address(b2, "reviewer")];
  assert.match(x, /^bob\/reviewer-[a-z2-9]{4}$/);
  assert.notEqual(x, y);
  await a.call("send", { as: lead, to: x, body: "for x" });
  assert.equal((await b2.call("check_inbox", { as: y })).messages.length, 0);
  assert.equal((await b.call("check_inbox", { as: x })).messages[0].body, "for x");
  await b2.close();
});

test("a session takes back its address, but not another account's", async () => {
  const x = await address(b, "restarted");
  await a.call("send", { as: lead, to: x, body: "while you were away" });
  const again = await hub.session(tokB);
  assert.equal((await again.call("register", { address: x, client: "codex", session_ref: "s-1" })).address, x);
  assert.equal((await again.call("check_inbox", { as: x })).messages.length, 1);
  assert.equal((await b.call("list_agents")).find((e) => e.address === x).session_ref, "s-1");
  const seen = (await a.call("list_agents")).find((e) => e.address === x);
  assert.deepEqual([seen.client, seen.session_ref, seen.description], ["codex", undefined, "restarted"]);
  assert.match((await a.call("register", { address: x })).error, /not an address of your account/);
  await again.close();
});

test("without task support, waiting returns the message at once, with its context", async () => {
  const x = await address(b, "live");
  const waiting = b.call("wait_for_message", { as: x });
  await until(async () => (await reachable(x)) === "now");
  const t0 = Date.now();
  const sent = await a.call("send", { as: lead, to: x, body: "review", context: "we chose SQLite" });
  const { messages: [m] } = await waiting;
  assert.ok(Date.now() - t0 < 1000);
  assert.match(sent.delivery, /delivered/);
  assert.deepEqual([m.from, m.context_chars], [lead, 15]);
  assert.equal((await b.call("get_context", { message_id: m.message_id })).context, "we chose SQLite");
  await b.call("ack", { as: x, message_ids: [m.message_id] });
  assert.equal((await a.call("get_thread", { thread_id: sent.thread_id })).total, 1);
});

test("two readers of one address never get the same message; an unacked one comes back", async () => {
  const x = await address(b, "pool");
  const b2 = await hub.session(tokB);
  await a.call("send", { as: lead, to: x, body: "once" });
  const got = await Promise.all([b, b2].map((s) => s.call("check_inbox", { as: x })));
  assert.equal(got.flatMap((g) => g.messages).length, 1);
  const t = Date.now();
  const again = await b2.call("wait_for_message", { as: x });
  assert.equal(again.messages.length, 1);
  assert.ok(Date.now() - t < 4000, "a waiter gets it as soon as the lease ends");
  await b2.call("ack", { as: x, message_ids: [again.messages[0].message_id] });
  await sleep(2100);
  assert.equal((await b2.call("check_inbox", { as: x })).messages.length, 0);
  await b2.close();
});

test("accounts cannot read, ack or act for each other", async () => {
  const x = await address(b, "private");
  const s = await a.call("send", { as: lead, to: x, body: "x", context: "private" });
  const c = await hub.session(tokC);
  const spy = await address(c, "spy");
  assert.match((await c.call("get_thread", { thread_id: s.thread_id })).error, /take part/);
  assert.match((await c.call("get_context", { message_id: s.message_id })).error, /take part/);
  assert.match((await c.call("send", { as: spy, to: x, thread_id: s.thread_id, body: "hi" })).error, /take part/);
  assert.equal((await c.call("ack", { as: spy, message_ids: [s.message_id] })).acked, 0);
  for (const tool of ["check_inbox", "wait_for_message"]) assert.match((await c.call(tool, { as: x })).error, /not a session of your account/);
  assert.match((await c.call("send", { as: x, to: lead, body: "forged" })).error, /not a session of your account/);
  assert.equal((await hub.http("/mcp", "wrong", "POST", {})).status, 401);
  assert.equal((await hub.http("/admin/accounts", tokA, "POST", { name: "x" })).status, 403);
  await c.close();
});

test("a third account cannot be pulled into a thread", async () => {
  const c = await hub.session(tokC);
  const [x, y] = [await address(b, "inside"), await address(c, "outside")];
  const { thread_id } = await a.call("send", { as: lead, to: x, body: "between us" });
  assert.match((await b.call("send", { as: x, to: y, thread_id, body: "look" })).error, /not part of this thread/);
  await c.close();
});

test("a thread stops at its message limit", async () => {
  const x = await address(b, "chatty");
  const { thread_id } = await a.call("send", { as: lead, to: x, body: "0" });
  for (let i = 1; i < 30; i++) // both sides talk, so neither reaches the unread limit first
    assert.ok((i % 2 ? await b.call("send", { as: x, to: lead, thread_id, body: `${i}` })
      : await a.call("send", { as: lead, to: x, thread_id, body: `${i}` })).ok);
  assert.match((await a.call("send", { as: lead, to: x, thread_id, body: "30" })).error, /limit/);
});

test("one account cannot flood the others or take endless addresses", async () => {
  const s = await hub.session(await hub.account("noisy"));
  const spam = await address(s, "spam");
  for (let r = 0; r < 5; r++) {
    const x = await address(b, `victim${r}`);
    for (let i = 0; i < 20; i++) assert.ok((await s.call("send", { as: spam, to: x, body: "x" })).ok);
    if (r === 0) assert.match((await s.call("send", { as: spam, to: x, body: "x" })).error, /20 unread/);
  }
  assert.match((await s.call("send", { as: spam, to: lead, body: "x" })).error, /100 messages this hour/);
  for (let i = 1; i < 100; i++) await address(s, "more");
  assert.match((await s.call("register", { name: "more", description: "x" })).error, /100 addresses/);
  const noisy = await hub.account("noisy2");
  for (let i = 0; i < 100; i++) assert.equal((await hub.http("/wake", noisy, "PUT", { role: `r${i}`, url: null, token: null })).status, 200);
  assert.equal((await hub.http("/wake", noisy, "PUT", { role: "r100", url: null, token: null })).status, 400);
  await s.close();
});

test("a rotated token replaces the old one and ends its waits", async () => {
  const s = await hub.session(await hub.account("gina"));
  const x = await address(s, "g");
  const waiting = s.call("wait_for_message", { as: x });
  await until(async () => (await reachable(x)) === "now");
  await hub.account("gina");
  assert.match((await waiting).error, /replaced/);
  await assert.rejects(s.call("list_agents"), /unknown or expired token|401/);
});

test("removing an account deletes its token, addresses and every thread it took part in", async () => {
  const tok = await hub.account("frank");
  const e = await hub.session(tok);
  const [x, y] = [await address(e, "temp"), await address(b, "quoted")];
  const { thread_id } = await e.call("send", { as: x, to: y, body: "Jane Doe", subject: "Jane" });
  await b.call("send", { as: y, to: x, thread_id, body: "re: Jane Doe" });
  assert.equal((await (await hub.http("/admin/accounts", hub.admin, "DELETE", { name: "frank" })).json()).removed, true);
  assert.equal((await hub.http("/mcp", tok, "POST", {})).status, 401);
  assert.equal(await reachable(x), undefined);
  assert.match((await b.call("get_thread", { thread_id })).error, /No thread/);
});

test("messages survive a hub restart", async () => {
  const x = await address(b, "durable");
  await a.call("send", { as: lead, to: x, body: "still here" });
  await hub.restart();
  assert.equal((await b.call("check_inbox", { as: x })).messages[0].body, "still here");
});

test("messages and unused addresses are deleted after their time", async () => {
  const h = await startHub({ port: 18791, vars: { RETENTION_MS: 1500, SESSION_TTL_MS: 4000 } });
  const s = await h.session(await h.account("x"));
  const [x, y] = [await address(s, "one"), await address(s, "two")];
  const { thread_id } = await s.call("send", { as: x, to: y, body: "old" });
  assert.equal((await s.call("get_thread", { thread_id })).total, 1);
  await until(async () => (await s.call("get_thread", { thread_id })).error, 6000);
  await until(async () => (await s.call("list_agents")).length === 0, 8000);
  await s.close(); await h.close();
});

test("tokens: listed without their value, and refused once they expire", async () => {
  const made = await (await hub.http("/admin/accounts", hub.admin, "POST", { name: "temp-user", days: 30 })).json();
  assert.match(made.token, /^a2a_[0-9a-f]{64}$/);
  const list = await (await hub.http("/admin/accounts", hub.admin)).text();
  assert.ok(list.includes("temp-user") && !list.includes(made.token));
  assert.equal((await hub.http("/admin/accounts", hub.admin, "POST", { name: "temp-user", days: 0 })).status, 400);
  assert.equal((await hub.http("/admin/accounts", made.token)).status, 403);
  const s = await hub.session(made.token);
  await s.call("list_agents"); await s.close();
  const row = (await (await hub.http("/admin/accounts", hub.admin)).json()).find((a) => a.name === "temp-user");
  const today = new Date().toISOString().slice(0, 10);
  assert.deepEqual([row.token_created, row.last_used], [today, today]);
});

test("text with a NUL character is refused instead of cut off", async () => {
  const x = await address(b, "nul");
  assert.match((await a.call("send", { as: lead, to: x, body: "a\0b" })).error, /NUL/);
});

/** A script without an MCP library: no initialize, no tasks, only tools/call. */
const script = (token) => async (name, args, signal) => {
  const res = await fetch(hub.url + "/mcp", { method: "POST", signal, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const { result } = JSON.parse((await res.text()).match(/\{"(?:jsonrpc|result|id)".*/)[0]);
  return JSON.parse(result.content[0].text);
};

test("a script that only knows the old tools and plain HTTP keeps working", async () => {
  const call = script(tokB);
  const { address: x } = await call("register", { name: "loop", description: "a script" });
  assert.equal((await call("register", { address: x })).address, x);
  const { message_id } = await a.call("send", { as: lead, to: x, body: "job", context: "details" });
  const { messages: [m] } = await call("wait_for_message", { as: x });
  assert.deepEqual([m.message_id, m.from, m.body, m.context_chars], [message_id, lead, "job", 7]);
  assert.equal((await call("ack", { as: x, message_ids: [m.message_id] })).acked, 1);
  assert.equal((await call("get_context", { message_id })).context, "details");
  assert.equal((await call("send", { as: x, to: m.from, thread_id: m.thread_id, body: "done" })).thread_id, m.thread_id);
});

test("a client that is killed while it waits takes no message with it", async () => {
  for (const tool of ["wait_for_message", "listen"]) {
    const x = await address(b, "killed");
    const first = new AbortController();
    const dead = script(tokB)(tool, { as: x }, first.signal).catch(() => {});
    await until(async () => (await reachable(x)) === "now");
    first.abort(); await dead;
    if (process.env.RUNTIME !== "cloudflare") await until(async () => (await reachable(x)) === "when_it_checks", 2000); // the hub notices by itself
    const second = script(tokB)(tool, { as: x });
    await sleep(300);
    await a.call("send", { as: lead, to: x, body: "for the living" });
    assert.equal((await Promise.race([second, sleep(5000).then(() => ({ messages: [] }))])).messages[0]?.body, "for the living", tool);
  }
});
