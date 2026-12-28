import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fakeFire, sleep, startHub, until } from "./harness.mjs";

let hub, fire, tokA, tokB, a, b, lead;
before(async () => {
  fire = await fakeFire();
  hub = await startHub({ port: 18786, vars: { FIRE_URL_PREFIX: fire.prefix, LEASE_MS: 2000, WAKE_COOLDOWN_MS: 1000 } });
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

const wakeable = async (r) => ({ to: await standing(r), fires: () => fire.fires.filter((f) => f.url === `/${r}/fire`).length });
const ackAll = async (r) => {
  const { messages } = await b.call("check_inbox", { as: r });
  if (messages.length) await b.call("ack", { as: r, message_ids: messages.map((m) => m.message_id) });
  return messages.length;
};

test("mail that was waiting while the trigger was off wakes once it is on", async () => {
  const w = await wakeable("early");
  await hub.http("/wake", tokB, "PUT", { role: "early", url: null, token: null });
  await a.call("send", { as: lead, to: w.to, body: "x" });
  await sleep(300);
  assert.equal(w.fires(), 0);
  await standing("early");
  await until(() => w.fires() === 1);
  await ackAll("early");
});

test("a session that dies holding a message causes another wake, even after the hub gave up", async () => {
  const w = await wakeable("dying");
  await a.call("send", { as: lead, to: w.to, body: "x" });
  await until(async () => /gave up/.test((await a.call("list_agents")).find((x) => x.address === w.to).last_wake_error ?? ""));
  await b.call("check_inbox", { as: "dying" }); // reads, never acks
  await until(() => w.fires() === 4);
  await ackAll("dying");
});

test("a backlog larger than one page keeps waking until it is read", async () => {
  const w = await wakeable("backlog");
  for (let i = 0; i < 18; i++) await a.call("send", { as: lead, to: w.to, body: `${i}` });
  let read = 0;
  for (let i = 1; i <= 4; i++) { await until(() => w.fires() >= i); read += await ackAll("backlog"); }
  assert.equal(read, 18);
});

test("Retry-After holds even when new mail arrives", async () => {
  const w = await wakeable("limited");
  fire.status = 429; fire.retryAfter = 4;
  await a.call("send", { as: lead, to: w.to, body: "1" });
  await until(() => w.fires() === 1);
  await sleep(200);
  fire.status = 200; fire.retryAfter = null;
  await a.call("send", { as: lead, to: w.to, body: "2" });
  await sleep(2500);
  assert.equal(w.fires(), 1);
  await until(() => w.fires() === 2);
  await ackAll("limited");
});

test("replacing the account token removes its wake triggers", async () => {
  const token = await hub.account("hana");
  const put = (t) => hub.http("/wake", t, "PUT", { role: "h", description: "h", url: `${fire.prefix}h/fire`, token: "t" });
  const state = async () => (await a.call("list_agents")).find((x) => x.address === "hana/h").reachable;
  assert.equal((await put(token)).status, 200);
  assert.equal(await state(), "starts_new_session");
  await hub.account("hana");
  assert.equal(await state(), "when_it_checks");
});
