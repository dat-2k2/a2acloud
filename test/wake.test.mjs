import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fakeFire, sleep, startHub, until } from "./harness.mjs";

let hub, fire, tokA, tokB, a, b, lead;
before(async () => {
  fire = await fakeFire();
  hub = await startHub({ port: 18788, vars: { FIRE_URL_PREFIX: fire.prefix, LEASE_MS: 2000, WAKE_COOLDOWN_MS: 1000 } });
  [tokA, tokB] = await Promise.all(["alice", "bob"].map(hub.account));
  a = await hub.session(tokA); b = await hub.session(tokB);
  lead = (await a.call("register", { name: "lead", description: "plans" })).address;
});
after(async () => { await a?.close(); await b?.close(); await hub?.close(); fire?.close(); });

/** A standing role of bob's, created together with its wake trigger. */
const standing = async (r, path = r) => {
  const res = await hub.http("/wake", tokB, "PUT", { role: r, description: r, url: `${fire.prefix}${path}/fire`, token: "t" });
  assert.equal(res.status, 200);
  return `bob/${r}`;
};

test("full loop: A sends, the hub fires B's routine, the woken B replies while A waits", async () => {
  const to = "bob/reviewer";
  assert.equal((await hub.http("/wake", tokB, "PUT", { role: "reviewer", description: "reviews", url: `${fire.prefix}trig_1/fire`, token: "sk-secret" })).status, 200);
  fire.fires = [];
  fire.onFire = async () => { // the woken session: new client, no memory, only the hub
    fire.onFire = null;
    const s = await hub.session(tokB);
    const { messages: [m] } = await s.call("check_inbox", { as: "reviewer" });
    await s.call("ack", { as: "reviewer", message_ids: [m.message_id] });
    await s.call("send", { as: "reviewer", to: m.from, thread_id: m.thread_id, body: "LGTM" });
    await s.close();
  };
  await a.call("send", { as: lead, to, body: "secret plan" });
  const { messages: [r] } = await a.call("wait_for_message", { as: lead });
  await a.call("ack", { as: lead, message_ids: [r.message_id] });
  assert.equal(r.body, "LGTM");
  await sleep(2500);
  assert.equal(fire.fires.length, 1, "an answered message is not fired again");
  const [f] = fire.fires;
  assert.equal(f.auth, "Bearer sk-secret");
  assert.equal(f.url, "/trig_1/fire");
  assert.ok(!f.body.text.includes("secret plan"));
});

test("a burst of messages fires once per cooldown", async () => {
  const to = await standing("busy", "trig_2");
  fire.fires = [];
  await Promise.all([1, 2, 3, 4].map((i) => a.call("send", { as: lead, to, body: `m${i}` })));
  await until(() => fire.fires.length === 2);
  assert.ok(fire.fires[1].at - fire.fires[0].at >= 950);
  const { messages } = await b.call("check_inbox", { as: "busy" });
  await b.call("ack", { as: "busy", message_ids: messages.map((m) => m.message_id) });
});

test("an unanswered message is fired three times, then reported", async () => {
  const to = await standing("ghost", "trig_4");
  fire.fires = [];
  await a.call("send", { as: lead, to, body: "anyone?" });
  await until(async () => /never read/.test((await a.call("list_agents")).find((x) => x.address === to).last_wake_error ?? ""));
  await sleep(1500);
  assert.equal(fire.fires.length, 3);
});

test("a failed fire is reported and retried", async () => {
  const to = await standing("flaky", "trig_3");
  fire.fires = []; fire.status = 503;
  await a.call("send", { as: lead, to, body: "x" });
  const err = await until(async () => (await a.call("list_agents")).find((x) => x.address === to).last_wake_error);
  assert.match(err, /503/);
  fire.status = 200;
  await until(() => fire.fires.length === 2);
});

test("wake url must be a routine endpoint", async () => {
  for (const url of ["https://evil.example/fire", `${fire.prefix}../x`, fire.prefix.replace("127.0.0.1", "127.0.0.1@evil.example")])
    assert.equal((await hub.http("/wake", tokA, "PUT", { role: "lead", url, token: "t" })).status, 400, url);
});

test("a trigger stops when its key is replaced", async () => {
  const s = await hub.session(tokA);
  const token = await hub.account("dee");
  assert.equal((await hub.http("/wake", token, "PUT", { role: "r", description: "r", url: `${fire.prefix}trig_9/fire`, token: "t" })).status, 200);
  await hub.account("dee");
  fire.fires = [];
  await s.call("send", { as: lead, to: "dee/r", body: "x" });
  await sleep(1500);
  assert.equal(fire.fires.filter((f) => f.url.includes("trig_9")).length, 0);
  await s.close();
});
