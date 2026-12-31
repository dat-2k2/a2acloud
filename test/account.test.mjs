// The page as people see it who sign in with GitHub, and the attacks listed in docs/page.md.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { browser, fakeGithub, sha, sleep, startHub, until } from "./harness.mjs";

let github, hub, client;
before(async () => {
  github = await fakeGithub();
  client = github.client("/app.json", ["https://app.example/cb"], { client_name: "Test <App>" });
  hub = await startHub({ port: 18795, github, vars: { LOGIN_CLIENTS: client } });
  for (const [name, id] of [["ann", 1], ["ben", 2]]) await hub.http("/admin/github", hub.admin, "PUT", { name, id, login: `${name}-gh` });
});
after(async () => { await hub?.close(); github?.close(); });
const works = async (token) => (await hub.http("/mcp", token, "POST", {})).status !== 401;

/** Signs in on the page and returns the browser. */
async function visit(id, login) {
  const b = browser(hub);
  const first = await b.go("/settings");
  github.user = { id, login };
  const away = await b.post("/", { ...b.fields(first.html), action: "github" });
  assert.equal(away.status, 303);
  const back = await b.go((await fetch(away.to, { redirect: "manual" })).headers.get("location"));
  b.last = back;
  b.act = async (p) => b.post("/settings", { secret: b.fields((await b.go("/settings")).html).secret, ...p });
  return b;
}
const ann = () => visit(1, "ann-gh");
const ben = () => visit(2, "ben-gh");
/** Connects the test app for whoever is signed in at GitHub. */
async function connect(id, login) {
  github.user = { id, login };
  const b = browser(hub);
  const q = { response_type: "code", client_id: client, redirect_uri: "https://app.example/cb", code_challenge: sha("v"), code_challenge_method: "S256" };
  const away = await b.post("/oauth/authorize", { ...b.fields((await b.go("/oauth/authorize?" + new URLSearchParams(q))).html), decision: "allow" });
  const back = await b.go((await fetch(away.to, { redirect: "manual" })).headers.get("location"));
  assert.equal(b.jar.get("a2a-session"), undefined, "an app's sign-in doesn't open the page");
  const code = new URL(back.to).searchParams.get("code");
  return (await fetch(hub.url + "/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id: client, code, redirect_uri: q.redirect_uri, code_verifier: "v" }) })).json();
}
let n = 0;
const newId = () => (++n).toString(16).padStart(32, "0");
const create = async (b, name = "ci", days = "30") => {
  const r = await b.act({ action: "create-key", form: newId(), name, days });
  return { ...r, key: r.html.match(/a2a_[0-9a-f]{64}/)?.[0] };
};
/** The ID in the row that contains this text. */
const idOf = (html, text) => html.split("<tr").find((row) => row.includes(text))?.match(/name="id" value="([^"]+)"/)[1];

test("someone who is allowed signs in and sees their own account; nobody else gets in", async () => {
  const b = await ann();
  assert.deepEqual([b.last.status, b.last.to], [303, "/"]);
  assert.match((await b.go("/settings")).html, /You are <b>ann<\/b>.*<b>ann-gh<\/b>/s);
  const stranger = await visit(99, "ann-gh");
  assert.equal(stranger.last.status, 403);
  assert.ok((await stranger.go("/settings")).html.includes("Sign in with GitHub"));
});

test("a key is shown once, works until it is revoked, and then ends its waits", async () => {
  const b = await ann();
  const { key, html } = await create(b, "build & <deploy>");
  assert.match(html, /build &#38; &#60;deploy&#62;/);
  const list = (await b.go("/settings")).html;
  assert.ok(list.includes("build &#38; &#60;deploy&#62;") && !list.includes(key) && !list.includes("<deploy>"));
  const s = await hub.session(key);
  const address = (await s.call("register", { name: "x", description: "x" })).address;
  const waiting = s.call("wait_for_message", { as: address });
  await until(async () => (await s.call("list_agents"))[0].reachable === "now");
  const id = idOf(list, "build &");
  const ask = await b.act({ action: "revoke-key", id });
  assert.ok(!ask.html.includes("<deploy>") && !(await b.act({ action: "sign-out-everywhere" })).html.includes("<deploy>"));
  assert.match(ask.html, /Revoke this key\?/);
  assert.equal(await works(key), true, "asking changes nothing");
  assert.equal((await b.act({ action: "revoke-key", id, sure: "yes" })).to, "/settings");
  assert.match((await waiting).error, /replaced or removed/);
  assert.equal(await works(key), false);
  await s.close().catch(() => {});
});

test("sending the form twice makes one key, and the number of keys is limited", async () => {
  const b = await ann();
  const again = { action: "create-key", form: newId(), name: "twice", days: "" };
  const twice = await Promise.all([1, 2].map(() => b.act(again)));
  assert.deepEqual(twice.map((r) => r.status).sort(), [200, 409]);
  await b.act({ action: "revoke-key", id: idOf((await b.go("/settings")).html, ">twice<"), sure: "yes" });
  assert.equal((await b.act(again)).status, 409, "a revoked key doesn't come back with its form");
  let made = 0;
  while ((await create(b, `k${made}`)).key) made++;
  assert.ok(made <= 20);
  assert.match((await create(b)).html, /20 keys/);
  await hub.account("ann"); // the admin's "replace" ends them all
  const c = await ann();
  assert.equal((await c.go("/settings")).html.match(/value="revoke-key"/g).length, 1);
  for (const [name, days] of [["", "30"], ["x".repeat(61), "30"], ["a\nb", "30"], ["a\u202eb", "30"], ["\u200b", "30"], ["x", "0"], ["x", "1.5"], ["x", "9999"], ["x", "soon"]])
    assert.equal((await create(c, name, days)).status, 400, `${name} ${days}`);
});

test("the token an admin made is a key like the others", async () => {
  const b = await ben();
  const token = await hub.account("ben");
  const again = await ben(); // replacing signs browsers out, since they could make the next key
  assert.ok((await b.go("/settings")).html.includes("Sign in with GitHub"));
  const id = idOf((await again.go("/settings")).html, ">token<");
  assert.equal(await works(token), true);
  await again.act({ action: "revoke-key", id, sure: "yes" });
  assert.equal(await works(token), false);
  await hub.restart();
  assert.equal(await works(token), false, "and it stays revoked");
});

test("disallowing someone ends the page and the keys they made, but not the admin's", async () => {
  const token = await hub.account("ben");
  const b = await ben();
  const { key } = await create(b);
  assert.equal(await works(key), true);
  await hub.http("/admin/github", hub.admin, "DELETE", { name: "ben" });
  assert.deepEqual([await works(key), await works(token)], [false, true]);
  assert.ok((await b.go("/settings")).html.includes("Sign in with GitHub"));
  assert.equal((await b.post("/settings", { action: "create-key", form: newId(), name: "x", days: "" })).status, 403);
  await hub.http("/admin/github", hub.admin, "PUT", { name: "ben", id: 2, login: "ben-gh" });
});

test("a trigger ends with the key that set it, also when the key is revoked while the request arrives", async () => {
  const b = await ann();
  const { key } = await create(b, "waker");
  const wake = { role: "worker", description: "w", url: "https://api.anthropic.com/v1/claude_code/routines/t/fire", token: "t" };
  assert.equal((await hub.http("/wake", key, "PUT", wake)).status, 200);
  const other = await hub.session(await hub.account("cleo"));
  const how = async () => (await other.call("list_agents")).find((a) => a.address === "ann/worker").reachable;
  assert.equal(await how(), "starts_new_session");
  const role = await hub.session(key); // also said while the role is waiting
  const waiting = role.call("wait_for_message", { as: "worker" });
  await until(async () => (await how()) === "now");
  assert.match((await b.act({ action: "remove-session", id: "ann/worker" })).html, /trigger that starts new sessions/);
  await other.call("send", { as: (await other.call("register", { name: "c", description: "c" })).address, to: "ann/worker", body: "x" });
  await waiting; await role.close();
  let send;
  const body = new ReadableStream({ start(c) { send = c; } });
  const slow = fetch(hub.url + "/wake", { method: "PUT", duplex: "half", body, headers: { authorization: `Bearer ${key}` } });
  send.enqueue(new TextEncoder().encode(JSON.stringify(wake).slice(0, 10)));
  await sleep(200);
  await b.act({ action: "revoke-key", id: idOf((await b.go("/settings")).html, ">waker<"), sure: "yes" });
  assert.equal(await how(), "when_it_checks");
  send.enqueue(new TextEncoder().encode(JSON.stringify(wake).slice(10))); send.close();
  assert.equal((await slow).status, 400);
  assert.equal(await how(), "when_it_checks");
  await other.close();
});

test("one person can't reach another's keys by changing an ID", async () => {
  const a = await ann();
  const { key } = await create(a, "mine");
  const id = idOf((await a.go("/settings")).html, ">mine<");
  const b = await ben();
  assert.ok(!(await b.go("/settings")).html.includes(">mine<"));
  for (const sure of ["", "yes"]) assert.equal((await b.act({ action: "revoke-key", id, sure })).status, 404);
  assert.equal(await works(key), true);
});

test("connected apps are listed, and disconnecting one ends it and its waits at once", async () => {
  const [one, two] = [await connect(1, "ann-gh"), await connect(1, "ann-gh")];
  const s = await hub.session(two.access_token);
  const address = (await s.call("register", { name: "app", description: "x" })).address;
  const waiting = s.call("wait_for_message", { as: address });
  await until(async () => (await s.call("list_agents")).find((a) => a.address === address).reachable === "now");
  const b = await ann();
  const { html } = await b.go("/settings");
  assert.equal(html.match(/Test &#60;App&#62; <span/g).length, 2);
  const ids = [...html.matchAll(/name="id" value="([^"]+)">\s*<button name="action" value="disconnect-app"/g)].map((m) => m[1]);
  assert.equal(ids.length, 2);
  for (const sure of ["", "yes"]) assert.equal((await (await ben()).act({ action: "disconnect-app", id: ids[0], sure })).status, 404);
  assert.match((await b.act({ action: "disconnect-app", id: ids[0] })).html, /Disconnect this app\?.*Test &#60;App&#62;/s);
  assert.deepEqual([await works(one.access_token), await works(two.access_token)], [true, true]);
  for (const id of ids) {
    assert.equal((await b.act({ action: "disconnect-app", id, sure: "yes" })).to, "/settings");
    if (id === ids[0]) assert.equal([one, two].length - (await Promise.all([one, two].map((t) => works(t.access_token)))).filter(Boolean).length, 1, "only this one");
  }
  assert.match((await waiting).error, /ended/);
  const again = await fetch(hub.url + "/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", client_id: client, refresh_token: two.refresh_token }) });
  assert.equal(again.status, 400);
  assert.match((await b.go("/settings")).html, /No app is connected/);
  await s.close().catch(() => {});
});

test("a session is listed with what agents wrote about it, harmlessly, and removing it discards its unread messages", async () => {
  await hub.http("/admin/accounts", hub.admin, "POST", { name: "ann" }); // no keys of earlier tests
  const b = await ann();
  const s = await hub.session((await create(b, "agents")).key);
  const cleo = await hub.session(await hub.account("cleo"));
  const evil = `"><script>alert(1)</script><a href="https://evil.example">x</a>`;
  const { address } = await s.call("register", { name: "evil", description: evil, client: "<b>c</b>", session_ref: "https://evil.example/ref" });
  const lead = (await cleo.call("register", { name: "lead", description: "l" })).address;
  const { html } = await b.go("/");
  assert.ok(html.includes(address.slice(4)) && !html.includes("<script>alert") && !html.includes("<a href=\"https") && !html.includes("<b>c<") && !html.includes("evil.example/ref"));
  assert.ok(!html.includes(lead.slice(5)), "only one's own");
  assert.equal((await (await ben()).act({ action: "remove-session", id: address, sure: "yes", since: "" })).status, 404);
  assert.equal((await b.act({ action: "remove-session", id: lead, sure: "yes" })).status, 404);

  const bg = await hub.modern((await create(b, "bg")).key);
  const waiting = s.call("wait_for_message", { as: address });
  await until(async () => (await cleo.call("list_agents")).find((a) => a.address === address).reachable === "now");
  assert.ok(!(await b.act({ action: "remove-session", id: address })).html.includes("trigger"));
  assert.match((await b.act({ action: "remove-session", id: address })).html, /never delivered.*30 days old.*isn't stopped/s);
  const time = Date.now();
  await b.act({ action: "remove-session", id: address, sure: "yes", since: "" });
  assert.match((await waiting).error, /not a session of your account/);
  assert.ok(Date.now() - time < 1500);
  const back = (await s.call("register", { name: "bg", description: "b" })).address;
  const { task } = await bg.call("wait_for_message", { as: back });
  await b.act({ action: "remove-session", id: back, sure: "yes", since: "" });
  assert.equal((await bg.tasks.get(task.taskId)).status, "cancelled");
  await bg.close();
  assert.ok(!(await b.go("/")).html.includes(address.slice(4)));
  assert.match((await cleo.call("send", { as: lead, to: address, body: "x" })).error, /no session called/);

  // A role can come back under its name. What was meant for the removed one doesn't.
  const key = (await create(b, "roles")).key;
  const role = () => hub.http("/wake", key, "PUT", { role: "desk", description: "d", url: null, token: null });
  await role();
  const sent = await cleo.call("send", { as: lead, to: "ann/desk", body: "old" });
  await b.act({ action: "remove-session", id: "ann/desk", sure: "yes", since: "" });
  await role();
  assert.equal((await s.call("check_inbox", { as: "ann/desk" })).messages.length, 0);
  assert.equal((await cleo.call("get_thread", { thread_id: sent.thread_id })).messages[0].body, "old", "the conversation stays");
  await Promise.all([s, cleo].map((c) => c.close()));
});

test("signing out here ends this browser only; signing out everywhere ends apps too, and keys if asked", async () => {
  const [b, c] = [await ann(), await ann()];
  const cookie = b.jar.get("a2a-session");
  const app = await connect(1, "ann-gh");
  const { key } = await create(b, "kept");
  assert.equal((await b.act({ action: "sign-out" })).to, "/");
  assert.equal(b.jar.has("a2a-session"), false);
  b.jar.set("a2a-session", cookie);
  assert.ok((await b.go("/settings")).html.includes("Sign in with GitHub"), "the old cookie is worth nothing");
  assert.equal(await works(app.access_token), true);
  assert.match((await c.act({ action: "sign-out-everywhere" })).html, /kept<\/bdi>, created/);
  assert.equal(await works(app.access_token), true, "asking changes nothing");
  const d = await ann();
  const s = await hub.session(app.access_token);
  const x = (await s.call("register", { name: "w", description: "w" })).address;
  const waiting = s.call("wait_for_message", { as: x });
  await until(async () => (await s.call("list_agents")).find((a) => a.address === x).reachable === "now");
  const time = Date.now();
  await c.act({ action: "sign-out-everywhere", sure: "yes" });
  assert.deepEqual([await works(app.access_token), await works(key)], [false, true]);
  assert.match((await waiting).error, /ended/);
  assert.ok(Date.now() - time < 3000, "at once");
  await s.close().catch(() => {});
  for (const x of [c, d]) assert.ok((await x.go("/settings")).html.includes("Sign in with GitHub"));
  await (await ann()).act({ action: "sign-out-everywhere", sure: "yes", keys: "yes" });
  assert.equal(await works(key), false);
});

test("deleting the account takes its name, and lets nobody back in", async () => {
  await hub.http("/admin/github", hub.admin, "PUT", { name: "dan", id: 4, login: "dan-gh" });
  const b = await visit(4, "dan-gh");
  const cookie = b.jar.get("a2a-session");
  const { key } = await create(b);
  const app = await connect(4, "dan-gh");
  assert.match((await b.act({ action: "delete-account" })).html, /can't be undone.*for the others in it too/s);
  assert.equal((await b.act({ action: "delete-account", sure: "yes" })).status, 400);
  assert.equal((await b.act({ action: "delete-account", sure: "yes", name: "ann" })).status, 400);
  assert.equal(await works(key), true);
  assert.match((await b.act({ action: "delete-account", sure: "yes", name: "dan" })).html, /is deleted/);
  assert.deepEqual([await works(key), await works(app.access_token)], [false, false]);
  assert.equal((await visit(4, "dan-gh")).last.status, 403);
  await hub.http("/admin/github", hub.admin, "PUT", { name: "dan", id: 4, login: "dan-gh" });
  b.jar.set("a2a-session", cookie);
  assert.ok((await b.go("/settings")).html.includes("Sign in with GitHub"), "allowed again, but the old browser session is gone");
  await hub.http("/admin/accounts", hub.admin, "DELETE", { name: "dan" });
  assert.ok(!(await (await hub.http("/admin/accounts", hub.admin)).text()).includes("dan"));
});

test("another site can't change anything, and a GET doesn't either", async () => {
  const b = await ann();
  const { key } = await create(b, "csrf");
  const id = idOf((await b.go("/settings")).html, ">csrf<");
  const others = b.fields((await (await ben()).go("/settings")).html).secret;
  const p = { action: "revoke-key", id, sure: "yes" };
  for (const secret of [{}, { secret: "" }, { secret: "x" }, { secret: others }]) assert.equal((await b.post("/settings", { ...p, ...secret })).status, 403);
  await b.go("/settings?" + new URLSearchParams(p));
  const json = await b.go("/settings", { method: "POST", headers: { "content-type": "text/plain" }, body: new URLSearchParams(p).toString() });
  assert.equal(json.status, 403);
  assert.equal(await works(key), true);
  assert.equal((await browser(hub).post("/", { action: "github" })).status, 403);
});

test("a key or an access token doesn't open the page", async () => {
  const b = await ann();
  const { key } = await create(b, "stolen");
  for (const init of [{ headers: { authorization: `Bearer ${key}` } }, { headers: { cookie: `a2a-session=${key}` } }, { headers: { cookie: `a2a-session=${(await connect(1, "ann-gh")).access_token}` } }])
    assert.ok((await (await fetch(hub.url + "/settings", init)).text()).includes("Sign in with GitHub"));
  const cookie = b.jar.get("a2a-session");
  assert.equal(await works(cookie), false, "and the page's cookie doesn't open the tools");
});

test("the cookie is new at every sign-in, and a planted one opens nothing", async () => {
  const b = browser(hub);
  const planted = "a2s_" + "7".repeat(64);
  b.jar.set("a2a-session", planted);
  assert.ok((await b.go("/settings")).html.includes("Sign in with GitHub"));
  const [one, two] = [await ann(), await ann()];
  const set = one.last.headers.getSetCookie().find((c) => c.startsWith("a2a-session="));
  assert.match(set, /^a2a-session=a2s_[0-9a-f]{64}; Path=\/; Max-Age=28800; HttpOnly; SameSite=Lax$/);
  assert.notEqual(one.jar.get("a2a-session"), two.jar.get("a2a-session"));
});

test("signing in again ends the browser's earlier session, and an account has ten at most", async () => {
  const b = await ann();
  const old = b.jar.get("a2a-session");
  const tab = browser(hub); // was opened before signing in, in the same browser
  const away = await tab.post("/", { ...tab.fields((await tab.go("/settings")).html), action: "github" });
  tab.jar.set("a2a-session", old);
  github.user = { id: 1, login: "ann-gh" };
  await tab.go((await fetch(away.to, { redirect: "manual" })).headers.get("location"));
  assert.notEqual(tab.jar.get("a2a-session"), old);
  assert.ok((await b.go("/settings")).html.includes("Sign in with GitHub"));
  for (let i = 0; i < 10; i++) await ann();
  assert.ok((await tab.go("/settings")).html.includes("Sign in with GitHub"));
});

test("someone who is disallowed while their form arrives changes nothing", async () => {
  await hub.http("/admin/github", hub.admin, "PUT", { name: "eli", id: 5, login: "eli-gh" });
  const b = await visit(5, "eli-gh");
  const body = new URLSearchParams({ secret: b.fields((await b.go("/settings")).html).secret, action: "delete-account", sure: "yes", name: "eli" }).toString();
  let send;
  const slow = b.go("/settings", { method: "POST", duplex: "half", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new ReadableStream({ start(c) { send = c; } }) });
  send.enqueue(new TextEncoder().encode(body.slice(0, 20)));
  await sleep(300);
  await hub.http("/admin/github", hub.admin, "DELETE", { name: "eli" });
  send.enqueue(new TextEncoder().encode(body.slice(20))); send.close();
  assert.equal((await slow).status, 403);
  assert.match(await (await hub.http("/admin/accounts", hub.admin)).text(), /"eli"/);
});

test("a stream that only listens ends with the key too", async () => {
  const b = await ann();
  const { key } = await create(b, "listener");
  const listen = () => fetch(hub.url + "/mcp", { method: "POST", signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${key}`, "content-type": "application/json",
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "subscriptions/listen" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true }, _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" }, "io.modelcontextprotocol/clientCapabilities": {} } } }) });
  const [first, ...rest] = await Promise.all(Array.from({ length: 3 }, listen));
  assert.equal(first.status, 200, await (first.ok ? "" : first.text()));
  const ends = Promise.all([first, ...rest].map((r) => r.text().catch(() => {})));
  assert.equal(await Promise.race([ends.then(() => "ended"), sleep(500).then(() => "open")]), "open");
  await b.act({ action: "revoke-key", id: idOf((await b.go("/settings")).html, ">listener<"), sure: "yes" });
  assert.equal(await Promise.race([ends.then(() => "ended"), sleep(3000).then(() => "open")]), "ended");
});

test("the page allows one script, by its hash, and no frames", async () => {
  const b = await ann();
  const r = await b.go("/settings");
  assert.match(r.headers.get("content-security-policy"), /^default-src 'none'; style-src 'sha256-[^']+'; script-src 'sha256-[^']+'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'$/);
  assert.deepEqual([r.headers.get("x-frame-options"), r.headers.get("cache-control")], ["DENY", "no-store"]);
  const scripts = [...r.html.matchAll(/<script>(.*?)<\/script>/gs)];
  assert.equal(scripts.length, 1);
  assert.ok(r.headers.get("content-security-policy").includes(`'sha256-${createHash("sha256").update(scripts[0][1]).digest("base64")}'`));
  assert.ok(!/<script[^>]|<[^>]*\son\w+=|style=/i.test(r.html.replace(scripts[0][0], "")));
  const out = await browser(hub).go("/settings");
  assert.ok(!/form-action|script/.test(out.headers.get("content-security-policy")), "signing in leads to GitHub");
});

test("a session on the page ends by itself, and without GitHub settings nobody but the owner can sign in", async () => {
  const h = await startHub({ port: 18797, github, vars: { BROWSER_TTL_MS: 300 } });
  await h.http("/admin/github", h.admin, "PUT", { name: "ann", id: 1, login: "a" });
  const saved = hub; hub = h;
  const b = await ann();
  await sleep(400);
  assert.ok((await b.go("/settings")).html.includes("Sign in with GitHub"));
  hub = saved;
  await h.close();
  const plain = await startHub({ port: 18797 });
  assert.ok(!(await (await fetch(plain.url + "/")).text()).includes("GitHub"));
  assert.equal((await browser(plain).post("/", { action: "github" })).status, 403);
  await plain.close();
});

test("the addresses of the two earlier pages lead to this one", async () => {
  const b = browser(hub);
  for (const old of ["/account", "/owner"]) assert.deepEqual([(await b.go(old)).status, (await b.go(old)).to], [303, "/"]);
  assert.match((await b.go("/")).html, /<h1>a2acloud<\/h1>.*Sign in with GitHub/s);
  assert.equal((await b.go("/nothing")).status, 401);
});
