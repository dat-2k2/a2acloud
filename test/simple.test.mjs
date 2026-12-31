// The four tools: join, send, listen and who. The old ones are in hub.test.mjs and tasks.test.mjs.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fakeFire, sleep, startHub, until } from "./harness.mjs";

const GONE = 1500, QUIET = 3000;
let hub, fire, tokA, tokB, a, b, lead;
before(async () => {
  fire = await fakeFire();
  hub = await startHub({ port: 18810, vars: { LEASE_MS: 2000, GONE_MS: GONE, QUIET_MS: QUIET, FIRE_URL_PREFIX: fire.prefix, WAKE_COOLDOWN_MS: 1000 } });
  [tokA, tokB] = await Promise.all(["alice", "bob"].map(hub.account));
  a = await hub.session(tokA); b = await hub.modern(tokB);
  lead = (await a.call("join", { name: "lead", about: "plans" })).as;
});
after(async () => { await a?.close(); await b?.close(); await hub?.close(); fire?.close(); });
const row = async (s, name) => (await s.call("who")).sessions.find((x) => x.name === name);
/** Alice's lead has read everything. The call goes on until her next one replaces it. */
const drain = async () => { a.call("listen", { as: lead, seen: 1e9 }).catch(() => {}); await sleep(100); };
const join = (s, name) => s.call("join", { name, about: name });

test("new sessions see four tools, and each result says what to do next", async () => {
  for (const s of [a, b]) {
    const { tools } = await s.client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["join", "send", "listen", "who"]);
    assert.deepEqual(Object.keys(tools[1].inputSchema.properties), ["as", "to", "reply_to", "body", "context"]);
  }
  const plain = await join(a, "Next Step!");
  assert.equal(plain.name, "next-step");
  assert.match(plain.as, /^next-step#[a-z2-9]{4}$/);
  assert.match(plain.next, /call listen.*can't bring you back.*check a2acloud/s);
  assert.match((await join(b, "next")).next, /background/);
  for (const name of ["", "!!", "bob/x"]) assert.ok((await join(a, name)).error, name);
  assert.equal((await join(a, "Kiểm Đơn")).name, "kiem-don");
});

test("a message comes with its context and says how to answer; the answer counts as having read it", async () => {
  const { as } = await join(b, "reviewer");
  const { task } = await b.call("listen", { as });
  const sent = await a.call("send", { as: lead, to: "bob/reviewer", body: "check my plan", context: "SQLite" });
  assert.deepEqual([sent.to, /30 seconds/.test(sent.delivery), sent.next.includes(`as: "${lead}"`)], ["bob/reviewer", true, true]);
  const got = b.parse((await b.tasks.waitFor(task.taskId, { pollIntervalMs: 100 })).result);
  const [m] = got.messages;
  assert.deepEqual([m.from, m.body, m.context, m.again], ["alice/lead", "check my plan", "SQLite", undefined]);
  assert.ok(got.next.includes(`reply_to`) && got.next.includes(`as: "${as}", seen: ${m.id}`));
  assert.equal((await row(b, "reviewer")).now, "Working on a message");
  assert.equal((await b.call("send", { as, reply_to: m.id, body: "fine" })).ok, true);
  await sleep(2200); // the lease is over
  assert.ok((await b.call("listen", { as })).task, "nothing left to hand out");
  const back = await a.call("listen", { as: lead });
  assert.deepEqual([back.messages[0].from, back.messages[0].body], ["bob/reviewer", "fine"]);
  // Naming the last message is enough when no answer is needed.
  const none = a.call("listen", { as: lead, seen: back.messages[0].id });
  await until(async () => (await row(b, "alice/lead")).now === "Listening");
  await b.call("send", { as, to: "alice/lead", body: "one more" });
  assert.deepEqual((await none).messages.map((x) => x.body), ["one more"]);
  await drain();
});

test("a message that got lost on the way comes at the next listen, not after the lease", async () => {
  const { as } = await join(b, "lossy");
  const { task } = await b.call("listen", { as });
  await a.call("send", { as: lead, to: "bob/lossy", body: "important" });
  await b.tasks.get(task.taskId); // the client crashes with the answer in its hands
  const { messages: [m] } = await b.call("listen", { as });
  assert.equal(m.body, "important");
  assert.match(m.again, /before/);
  assert.equal((await b.call("listen", { as })).messages.length, 1);
  assert.ok((await b.call("listen", { as })).task, "a session that never confirms doesn't spin");
  await until(async () => (await b.call("listen", { as })).messages?.length === 1, 4000);
  assert.ok((await b.call("listen", { as, seen: m.id })).task);
});

test("two messages in a row: answering one leaves the other, and a guessed number confirms nothing unread", async () => {
  const { as } = await join(b, "pair");
  for (const body of ["one", "two"]) await a.call("send", { as: lead, to: "bob/pair", body });
  await b.call("listen", { as, seen: 1e9 }).then((r) => assert.deepEqual(r.messages.map((m) => m.body), ["one", "two"]));
  const { messages: [one, two] } = await b.call("listen", { as });
  const sent = await b.call("send", { as, reply_to: two.id, body: "to two" });
  assert.match(sent.next, new RegExp(`already dealt with message ${one.id}, add seen: ${one.id}`));
  const left = await b.call("listen", { as });
  assert.deepEqual(left.messages.map((m) => m.id), [one.id]);
  await a.call("send", { as: lead, to: "bob/pair", body: "three" });
  assert.deepEqual((await b.call("listen", { as, seen: one.id })).messages.map((m) => m.body), ["three"]);
  assert.match((await b.call("send", { as, to: "alice/other", reply_to: one.id, body: "x" })).error, /no session called/);
  await drain();
});

test("contexts are cut into pages, and more is said", async () => {
  const { as } = await join(b, "big");
  for (let i = 0; i < 3; i++) await a.call("send", { as: lead, to: "bob/big", body: `${i}`, context: "x".repeat(20_000) });
  const one = await b.call("listen", { as });
  assert.equal(one.messages.length, 2);
  assert.match(one.next, /still waiting/);
  assert.deepEqual((await b.call("listen", { as, seen: one.messages.at(-1).id })).messages.map((m) => m.body), ["2"]);
});

test("a second session gets the next name while the first is alive, listening or not", async () => {
  const one = await join(b, "twin");
  const two = await join(b, "twin");
  assert.equal(two.name, "twin-2");
  assert.match(two.note, /"twin".*Tell your user/);
  assert.deepEqual([(await b.call("join", { name: "twin", as: one.as })).as, (await b.call("join", { name: "twin", as: two.as })).as], [one.as, two.as], "joining twice is harmless");
  const { task } = await b.call("listen", { as: one.as });
  const end = Date.now() + QUIET + 1000;
  while (Date.now() < end) { await b.tasks.get(task.taskId); await b.call("who"); await sleep(300); }
  assert.notEqual((await join(b, "twin")).name, "twin");
  assert.equal((await b.tasks.get(task.taskId)).status, "working");
});

test("a session whose client is gone loses its name to the next one, with what it hadn't dealt with, and is told", async () => {
  const old = await join(b, "desk");
  const first = await a.call("send", { as: lead, to: "bob/desk", body: "use A or B?" });
  await b.call("listen", { as: old.as });
  await b.call("send", { as: old.as, reply_to: first.message_id, body: "Which data?" });
  const { task } = await b.call("listen", { as: old.as });
  const q = (await a.call("listen", { as: lead })).messages.at(-1);
  await sleep(GONE + 700); // nobody asks about the wait
  await a.call("send", { as: lead, reply_to: q.id, body: "small" });
  const next = await join(b, "desk");
  assert.deepEqual([next.name, /1 message is waiting/.test(next.note)], ["desk", true]);
  const end = await b.tasks.get(task.taskId);
  assert.deepEqual([end.status, end.result.isError], ["completed", true]);
  assert.match(end.result.content[0].text, /took over this name/);
  for (const tool of ["listen", "send"]) assert.match((await b.call(tool, { as: old.as, to: "alice/lead", body: "x" })).error, /took over/);
  assert.match((await b.call("listen", { as: "desk" })).error, /exactly what join returned/);
  const { messages: [m] } = await b.call("listen", { as: next.as });
  assert.deepEqual([m.body, m.again, m.earlier_in_this_conversation.map((e) => e.body)], ["small", undefined, ["use A or B?", "Which data?"]]);
  assert.equal((await b.call("send", { as: next.as, reply_to: m.id, body: "A" })).ok, true, "the conversation goes on");
  await drain();
});

test("a session that called after its wait was dropped keeps its name longer", async () => {
  const { as } = await join(b, "paused");
  await b.call("listen", { as });
  await sleep(GONE * 1.5 + 200);
  await b.call("send", { as, to: "alice/lead", body: "still here" });
  await sleep(GONE + 200);
  assert.equal((await join(b, "paused")).name, "paused-2");
  await sleep(QUIET);
  assert.equal((await join(b, "paused")).name, "paused");
});

test("a waiting call without tasks ends when a newer one starts, and keeps the name", async () => {
  const s = await hub.session(tokB);
  const { as } = await join(s, "plain");
  const first = s.call("listen", { as });
  await until(async () => (await row(b, "plain")).now === "Listening");
  assert.equal((await join(b, "plain")).name, "plain-2");
  const second = s.call("listen", { as });
  assert.match((await first).next, /that call goes on/);
  await a.call("send", { as: lead, to: "bob/plain", body: "x" });
  assert.equal((await second).messages[0].body, "x");
  assert.equal((await row(b, "plain")).state, "needs its user");
  await s.close();
});

test("another account gains nothing by using the same name", async () => {
  const mine = (await join(b, "shared")).as;
  await a.call("send", { as: lead, to: "bob/shared", body: "for bob" });
  assert.match((await a.call("send", { as: lead, to: "shared", body: "secret" })).error, /no session called .*bob\/shared.*Ask your user/s, "never across accounts by itself");
  const theirs = await join(a, "shared");
  assert.equal(theirs.name, "shared");
  for (const as of [mine, "bob/" + mine, "bob/shared", `shared#${mine.split("#")[1]}`]) assert.ok((await a.call("listen", { as })).error, as);
  assert.ok((await a.call("join", { name: "shared", as: "bob/" + mine })).as !== mine);
  assert.equal((await a.call("send", { as: lead, to: "shared", body: "mine" })).to, "shared");
  const got = await b.call("listen", { as: mine });
  assert.deepEqual(got.messages.map((m) => m.body), ["for bob"]);
  assert.match((await a.call("send", { as: lead, reply_to: got.messages[0].id, body: "x" })).error, /You got no message/);
  assert.deepEqual([(await row(b, "shared")).about, (await row(b, "alice/shared")).about], ["shared", "shared"]);
  assert.match((await a.call("send", { as: lead, to: "nobody", body: "x" })).error, /There are: .*lead/);
});

test("old and new sessions reach each other, and an old address works with the new tools", async () => {
  const { address } = await b.call("register", { name: "vet", description: "old" });
  const { task } = await b.call("wait_for_message", { as: address });
  const sent = await a.call("send", { as: lead, to: address, body: "hello", context: "c" });
  const old = b.parse((await b.tasks.waitFor(task.taskId, { pollIntervalMs: 100 })).result);
  assert.deepEqual([old.messages[0].message_id, old.messages[0].context_chars], [sent.message_id, 1], "a wait from before the update ends as it was promised");
  assert.ok(old.next.includes(`listen with as: "${address}", seen: ${sent.message_id}`));
  const reply = await b.call("send", { as: address, to: "alice/lead", thread_id: old.messages[0].thread_id, body: "hi" });
  assert.equal(reply.thread_id, old.messages[0].thread_id);
  const again = await b.call("listen", { as: address });
  assert.deepEqual([again.messages[0].context, again.next.includes(`as: "${address}", seen: ${sent.message_id}`)], ["c", true]);
  assert.ok((await b.call("listen", { as: address, seen: sent.message_id })).task);
  assert.equal((await b.call("list_agents")).find((x) => x.address === "alice/lead").direction, "one_way");
  await drain();
});

test("sessions that are started for a role share it: each has its own message, and can answer it", async () => {
  const role = (role) => hub.http("/wake", tokB, "PUT", { role, description: "w", url: `${fire.prefix}${role}/fire`, token: "t" });
  assert.equal((await role("worker")).status, 200);
  assert.deepEqual([(await row(b, "worker")).state, (await row(b, "worker")).now], ["listening", "Starts when a message arrives"]);
  await a.call("send", { as: lead, to: "bob/worker", body: "job 1" });
  await until(() => fire.fires.length === 1);
  assert.match(fire.fires[0].body.text, /Join a2acloud as "worker" and listen/);
  const get = async () => { const { as, name } = await join(b, "worker"); assert.equal(name, "worker"); return { as, got: (await b.call("listen", { as })).messages }; };
  const one = await get();
  await a.call("send", { as: lead, to: "bob/worker", body: "job 2" });
  const two = await get();
  assert.deepEqual([one.got.map((m) => m.body), two.got.map((m) => m.body)], [["job 1"], ["job 2"]]);
  assert.ok((await b.call("listen", { as: two.as, seen: two.got[0].id })).task, "this doesn't confirm job 1");
  assert.equal((await b.call("send", { as: one.as, reply_to: one.got[0].id, body: "done 1" })).ok, true);
  await sleep(2200);
  assert.equal((await b.call("check_inbox", { as: "worker" })).messages.length, 0, "all confirmed; and prompts from before still work");
  // One that is read and never confirmed doesn't start sessions forever.
  await role("careless");
  const starts = () => fire.fires.filter((f) => f.url === "/careless/fire").length;
  const s = await hub.session(tokB);
  await a.call("send", { as: lead, to: "bob/careless", body: "no answer needed" });
  for (let i = 1; i <= 3; i++) {
    await until(() => starts() === i, 5000);
    const got = await s.call("listen", { as: (await join(s, "careless")).as });
    assert.deepEqual([got.messages.length, Boolean(got.messages[0].again), /also if it needed no answer/.test(got.next)], [1, i > 1, true]);
  }
  await sleep(3000);
  assert.equal(starts(), 3);
  for (const bad of ["my--worker", "nightly-"]) assert.equal((await role(bad)).status, 400, bad);
  assert.equal((await role("customer-support-triage-worker-eu1")).status, 200);
  assert.equal((await join(b, "customer-support-triage-worker-eu1")).name, "customer-support-triage-worker-eu1");
  await s.close(); await drain();
});

test("every name that is given out can be written to, and long ones are not cut", async () => {
  const long = "payments-service-reviewer-abcd"; // 30 characters
  for (const name of [long, long, "payments-service-reviewer-for-alpha", "abcdefghijklmnopqrstuvwxy-1234"]) {
    const r = await join(b, name);
    if (name.length > 30) { assert.match(r.error, /30 characters/); continue; }
    assert.equal((await a.call("send", { as: lead, to: `bob/${r.name}`, body: "x" })).to, `bob/${r.name}`);
    assert.equal((await b.call("join", { name, as: r.as })).as, r.as);
  }
  assert.equal((await join(b, "clerk")).name, "clerk");
  assert.equal((await join(b, "clerk")).name, "clerk-2");
  assert.equal((await a.call("send", { as: lead, to: "bob/clerk #2", body: "x" })).to, "bob/clerk-2", "a number is part of the name");
  const { address } = await b.call("register", { name: "a-rather-long-name-for-an-old1", description: "x" });
  assert.equal((await a.call("send", { as: lead, to: address, body: "x" })).to, address);
});

test("whoever takes over a name is told what an earlier session was already given, and any client can take it on", async () => {
  const s = await hub.session(tokB);
  const old = await join(s, "deployer");
  await a.call("send", { as: lead, to: "bob/deployer", body: "deploy" });
  await s.call("listen", { as: old.as });
  await sleep(QUIET + 200);
  const next = await join(s, "deployer");
  assert.equal(next.name, "deployer");
  assert.match((await b.call("listen", { as: next.as })).messages[0].again, /earlier session/);
  assert.equal((await a.call("list_agents")).find((x) => x.address === "bob/deployer").direction, "bidirectional");
  await s.close();
});

test("sessions silent for long are folded away, and come back by joining", async () => {
  const h = await startHub({ port: 18811, vars: { OLDER_MS: 1500, QUIET_MS: 500, GONE_MS: 500 } });
  const s = await h.session(await h.account("ann"));
  await s.call("join", { name: "old" });
  await sleep(1700);
  const { as } = await s.call("join", { name: "new" });
  const w = await s.call("who");
  assert.deepEqual([w.sessions.map((x) => x.name), w.silent_for_more_than_a_day], [["new"], ["old"]]);
  // One's own is silent, somebody else's is there: that has to be asked.
  const t = await h.session(await h.account("ben"));
  await t.call("join", { name: "old" });
  assert.match((await s.call("send", { as, to: "old", body: "x" })).error, /silent for more than a day.*ben\/old.*ann\/old.* for your own/s);
  assert.equal((await s.call("send", { as, to: "ann/old", body: "x" })).to, "old");
  assert.match((await s.call("join", { name: "old" })).note, /1 message is waiting/);
  await Promise.all([s.close(), t.close()]); await h.close();
});

test("a restart of the hub doesn't make a listening session look gone", async () => {
  const { as } = await join(b, "steady");
  const { task } = await b.call("listen", { as });
  await hub.restart();
  assert.equal((await join(b, "steady")).name, "steady-2");
  assert.equal((await b.tasks.get(task.taskId)).status, "working");
  await a.call("send", { as: lead, to: "bob/steady", body: "after" });
  assert.equal(b.parse((await b.tasks.waitFor(task.taskId, { pollIntervalMs: 100 })).result).messages[0].body, "after");
});
