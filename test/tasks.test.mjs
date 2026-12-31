// wait_for_message as an MCP task: what lets an idle session be told about a message.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sleep, startHub, until } from "./harness.mjs";

let hub, tokA, tokB, a, b, lead;
before(async () => {
  hub = await startHub({ port: 18785, vars: { LEASE_MS: 2000 } });
  [tokA, tokB] = await Promise.all(["alice", "bob"].map(hub.account));
  a = await hub.session(tokA); b = await hub.modern(tokB);
  lead = (await a.call("register", { name: "lead", description: "plans" })).address;
});
after(async () => { await a?.close(); await b?.close(); await hub?.close(); });
const address = async (name) => (await b.call("register", { name, description: name })).address;

test("a wait becomes a task that completes when a message arrives, on a new connection", async () => {
  const x = await address("idle");
  const { task } = await b.call("wait_for_message", { as: x });
  assert.equal(task.status, "working");
  assert.equal((await b.tasks.get(task.taskId)).status, "working");
  const sent = await a.call("send", { as: lead, to: x, body: "wake up", context: "c" });
  assert.match(sent.delivery, /within about 30 seconds/);
  const later = await hub.modern(tokB); // whoever polls for an idle session does not share its connection
  const done = await later.tasks.waitFor(task.taskId, { pollIntervalMs: 200 });
  const { messages: [m] } = later.parse(done.result);
  assert.deepEqual([m.body, m.from], ["wake up", lead]);
  assert.deepEqual((await later.tasks.get(task.taskId)).result, done.result, "the result stays available");
  await b.call("ack", { as: x, message_ids: [m.message_id] });
  await later.close();
});

test("mail that is already there is returned directly, without a task", async () => {
  const x = await address("ready");
  await a.call("send", { as: lead, to: x, body: "hi" });
  assert.equal((await b.call("wait_for_message", { as: x })).messages.length, 1);
});

test("a wait survives a hub restart", async () => {
  const x = await address("patient");
  const { task } = await b.call("wait_for_message", { as: x });
  await hub.restart();
  await a.call("send", { as: lead, to: x, body: "after restart" });
  assert.match(JSON.stringify((await b.tasks.waitFor(task.taskId, { pollIntervalMs: 200 })).result), /after restart/);
});

test("a message whose wait result was never read is offered again", async () => {
  const x = await address("lossy");
  const { task } = await b.call("wait_for_message", { as: x });
  await a.call("send", { as: lead, to: x, body: "important" });
  await b.tasks.get(task.taskId); // completes the task; pretend the session never saw it
  await until(async () => (await b.call("check_inbox", { as: x })).messages.length === 1, 4000);
});

test("waiting again replaces the earlier wait, and a wait can be cancelled", async () => {
  const x = await address("twice");
  const first = (await b.call("wait_for_message", { as: x })).task;
  const second = (await b.call("wait_for_message", { as: x })).task;
  assert.equal((await b.tasks.get(first.taskId)).status, "cancelled");
  await b.tasks.cancel(second.taskId);
  assert.equal((await b.tasks.get(second.taskId)).status, "cancelled");
  await a.call("send", { as: lead, to: x, body: "x" });
  assert.equal((await b.call("check_inbox", { as: x })).messages.length, 1, "a cancelled wait does not take the message");
});

test("another account cannot see or cancel a wait", async () => {
  const x = await address("mine");
  const { task } = await b.call("wait_for_message", { as: x });
  const c = await hub.modern(tokA);
  await assert.rejects(c.tasks.get(task.taskId), /not found/i);
  await assert.rejects(c.tasks.cancel(task.taskId), /not found/i);
  assert.equal((await b.tasks.get(task.taskId)).status, "working");
  assert.match((await c.call("wait_for_message", { as: x })).error, /not a session of your account/);
  await c.close();
});

test("list_agents shows a session with an open wait as reachable soon", async () => {
  const x = await address("visible");
  const state = async () => (await a.call("list_agents")).find((e) => e.address === x).reachable;
  assert.equal(await state(), "when_it_checks");
  const { task } = await b.call("wait_for_message", { as: x });
  assert.equal(await state(), "soon");
  await b.tasks.cancel(task.taskId);
  await sleep(50);
  assert.equal(await state(), "when_it_checks");
});

test("direction tells whether a message can bring a session back, and follows the client in use", async () => {
  const row = async (x) => (await a.call("list_agents")).find((e) => e.address === x);
  const two = await b.call("register", { name: "two-way", description: "x" });
  assert.deepEqual([two.direction, two.note], ["bidirectional", undefined]);
  const plain = await hub.session(tokB); // a client without background tasks
  const one = await plain.call("register", { name: "one-way", description: "x" });
  assert.equal(one.direction, "one_way");
  assert.match(one.note, /check your inbox/);
  assert.deepEqual([(await row(two.address)).direction, (await row(one.address)).direction], ["bidirectional", "one_way"]);

  // Both can send. Only the answer to the one-way session has to be fetched.
  assert.equal((await plain.call("send", { as: one.address, to: lead, body: "hi" })).ok, true);
  assert.match((await a.call("send", { as: lead, to: one.address, body: "hi" })).delivery, /not listening/);
  assert.match((await a.call("send", { as: lead, to: two.address, body: "hi" })).delivery, /not listening/);
  assert.equal((await plain.call("check_inbox", { as: one.address })).messages.length, 1);

  // The session goes on in a client that can wake it, first by waiting, then back by registering.
  await b.call("wait_for_message", { as: one.address });
  assert.equal((await row(one.address)).direction, "bidirectional");
  assert.equal((await plain.call("register", { address: one.address })).direction, "one_way");
  // Another account can't change it.
  await a.call("wait_for_message", { as: two.address });
  assert.equal((await row(two.address)).direction, "bidirectional");
  await plain.close();
});

test("polls of an idle session cost no write, and it still counts as waiting, also after a restart", async () => {
  const x = await address("frugal");
  const { task } = await b.call("wait_for_message", { as: x });
  const row = async () => (await a.call("list_agents")).find((e) => e.address === x);
  const { last_seen } = await row();
  for (let i = 0; i < 5; i++) { await sleep(20); await b.tasks.get(task.taskId); }
  assert.deepEqual([(await row()).last_seen, (await row()).reachable], [last_seen, "soon"]);
  await hub.restart();
  assert.equal((await row()).reachable, "soon");
});

test("deleting an account also deletes the copies that finished waits hold", async () => {
  const c = await hub.session(await hub.account("leaver"));
  const { address: from } = await c.call("register", { name: "x", description: "x" });
  const [x, y] = [await address("reader"), await address("other")];
  const [gone, kept] = [(await b.call("wait_for_message", { as: x })).task, (await b.call("wait_for_message", { as: y })).task];
  await c.call("send", { as: from, to: x, body: "please forget me" });
  await a.call("send", { as: lead, to: y, body: "stays" });
  for (const t of [gone, kept]) await b.tasks.waitFor(t.taskId, { pollIntervalMs: 100 });
  await hub.http("/admin/accounts", hub.admin, "DELETE", { name: "leaver" });
  await assert.rejects(b.tasks.get(gone.taskId));
  assert.match(JSON.stringify(await b.tasks.get(kept.taskId)), /stays/);
  await c.close();
});
