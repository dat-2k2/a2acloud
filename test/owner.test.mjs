// The page as the hub's owner sees it: the requirements and attacks listed in docs/page.md.
import assert from "node:assert/strict";
import { request } from "node:http";
import { after, before, test } from "node:test";
import { browser, fakeGithub, sha, sleep, startHub } from "./harness.mjs";

let github, hub, plain;
before(async () => {
  github = await fakeGithub();
  [plain, hub] = await Promise.all([startHub({ port: 18801 }), startHub({ port: 18802, github })]); // without and with GitHub
});
after(async () => { await Promise.all([hub?.close(), plain?.close()]); github?.close(); });

const formOf = (html, path) => browser({}).fields(html.match(new RegExp(`<form method="post" action="${path}">.*?</form>`, "s"))[0]);
async function owner(h = plain, token = h.admin) {
  const b = browser(h);
  const front = await b.go("/");
  b.last = await b.post("/", { ...formOf(front.html, "/"), action: "owner", token });
  b.act = async (p) => b.post("/settings", { secret: formOf((await b.go("/settings")).html, "/settings").secret, ...p });
  return b;
}
let n = 0;
const newId = () => (++n).toString(16).padStart(32, "0");
const create = async (b, account = "me", name = "claude", days = "30") => {
  const r = await b.act({ action: "create-key", form: newId(), account, name, days });
  return { ...r, key: r.html.match(/a2a_[0-9a-f]{64}/)?.[0] };
};
const works = async (h, token) => (await h.http("/mcp", token, "POST", {})).status !== 401;
const idOf = (html, text) => html.split("<tr").find((row) => row.includes(text))?.match(/name="id" value="([^"]+)"/)[1];

test("with only an admin token, the owner gets a working key in the browser", async () => {
  const b = browser(plain);
  assert.deepEqual([(await b.go("/owner")).to, (await b.go("/account")).to], ["/", "/"]);
  assert.doesNotMatch((await b.go("/")).html, /GitHub/);
  const o = await owner();
  assert.deepEqual([o.last.status, o.last.to], [303, "/"]);
  assert.match(o.last.headers.getSetCookie().join(), /HttpOnly; SameSite=Strict/);
  assert.match((await o.go("/settings")).html, new RegExp(`${plain.url}/mcp`));
  const { key } = await create(o);
  const s = await plain.session(key);
  const { address } = await s.call("register", { name: "lead", description: "<b>plans</b>" });
  assert.match(address, /^me\/lead-/);
  const { html } = await o.go("/");
  assert.ok(html.includes(address.slice(3)) && html.includes("&#60;b&#62;plans") && !html.includes("<b>plans") && !html.includes(key));
  await s.close();
});

test("a second key doesn't end the first, a form works once, and revoking asks first", async () => {
  const o = await owner();
  const one = await create(o, "two-keys", "one"), two = await create(o, "two-keys", "two");
  assert.ok(await works(plain, one.key) && await works(plain, two.key));
  const again = { action: "create-key", form: newId(), account: "two-keys", name: "three", days: "" };
  assert.equal((await o.act(again)).status, 200);
  assert.equal((await o.act(again)).status, 409);
  const id = idOf((await o.go("/settings")).html, "<bdi>one</bdi>");
  assert.match((await o.act({ action: "revoke-key", account: "two-keys", id })).html, /Revoke this key\?/);
  assert.ok(await works(plain, one.key));
  assert.equal((await o.act({ action: "revoke-key", account: "me", id, sure: "yes" })).status, 404, "the account must match");
  assert.equal((await o.act({ action: "revoke-key", account: "two-keys", id, sure: "yes" })).status, 303);
  assert.deepEqual([await works(plain, one.key), await works(plain, two.key)], [false, true]);
});

test("sessions can be removed, and an account deleted only with the admin token", async () => {
  const o = await owner();
  const { key } = await create(o, "gone");
  const s = await plain.session(key);
  const { address } = await s.call("register", { name: "x", description: "x" });
  await o.act({ action: "remove-session", account: "gone", id: address, sure: "yes", since: "" });
  assert.ok(!(await o.go("/")).html.includes(address));
  await s.close();
  assert.equal((await o.act({ action: "delete-account", account: "gone", sure: "yes" })).status, 403);
  assert.equal((await o.act({ action: "delete-account", account: "gone", sure: "yes", token: key })).status, 403);
  assert.ok(await works(plain, key));
  assert.equal((await o.act({ action: "delete-account", account: "gone", sure: "yes", token: plain.admin })).status, 303);
  assert.ok(!(await works(plain, key)));
});

test("nothing but the admin token opens the page, and it is no API key", async () => {
  const o = await owner();
  const { key } = await create(o, "thief");
  for (const wrong of [key, "", "x".repeat(64)]) assert.equal((await owner(plain, wrong)).last.status, 403);
  const b = browser(plain);
  for (const value of [key, plain.admin]) { b.jar.set("a2a-owner", value); assert.match((await b.go("/settings")).html, /Sign in as owner/); }
  assert.equal((await fetch(plain.url + "/settings", { headers: { authorization: `Bearer ${plain.admin}` } }).then((r) => r.text())).includes("thief"), false);
  assert.ok(!(await works(plain, plain.admin)));
});

test("other sites can't send forms, and a session ends when the owner signs out", async () => {
  const o = await owner();
  const change = { action: "create-key", form: newId(), account: "me", name: "csrf", days: "" };
  for (const secret of [undefined, "", "0".repeat(64)]) assert.equal((await o.post("/settings", { ...change, ...(secret !== undefined && { secret }) })).status, 403);
  const bare = browser(plain);
  assert.equal((await bare.post("/", { action: "owner", token: plain.admin })).status, 403, "signing in needs the form's own value");
  const old = new Map(o.jar);
  await o.act({ action: "sign-out" });
  const b = browser(plain);
  for (const [k, v] of old) b.jar.set(k, v);
  assert.match((await b.go("/settings")).html, /Sign in as owner/);
  assert.ok(!(await o.go("/settings")).html.includes("csrf"));
});

test("ten wrong attempts are enough, and a new admin token signs the owner out", async () => {
  const h = await startHub({ port: 18803 });
  const o = await owner(h);
  await create(o);
  for (let i = 0; i < 10; i++) assert.equal((await owner(h, "wrong")).last.status, 403);
  assert.equal((await owner(h)).last.status, 429, "also with the right one");
  assert.match((await o.go("/settings")).html, /as the owner of this hub/, "who is signed in stays");
  await h.restart({ ADMIN_TOKEN: "fedcba9876543210".repeat(4) });
  assert.match((await o.go("/settings")).html, /Sign in as owner/);
  assert.match((await owner(h, "fedcba9876543210".repeat(4))).last.to, /^\/$/);
  await h.close();
});

test("with GitHub: one page for both, and people are let in by username after a check", async () => {
  github.users["octo-friend"] = { id: 77, login: "Octo-Friend", type: "User" };
  github.users["some-org"] = { id: 78, login: "some-org", type: "Organization" };
  const b = browser(hub);
  const front = (await b.go("/")).html;
  assert.ok(front.includes("Sign in with GitHub") && front.includes("Sign in as owner"));
  const o = await owner(hub);
  assert.equal((await o.act({ action: "look-up", account: "friend", github: "nobody-here" })).status, 404);
  assert.equal((await o.act({ action: "look-up", account: "friend", github: "../user" })).status, 400);
  assert.match((await o.act({ action: "look-up", account: "friend", github: "some-org" })).html, /organization/);
  const found = await o.act({ action: "look-up", account: "friend", github: "@octo-friend" });
  assert.match(found.html, /Octo-Friend.*number 77/s);
  assert.ok(!(await o.go("/settings")).html.includes("Octo-Friend"), "looking up changes nothing");
  assert.equal((await o.post("/settings", { ...formOf(found.html, "/settings"), action: "allow" })).status, 200);
  assert.match((await o.go("/settings")).html, /Octo-Friend \(77\)/);
  assert.equal((await o.act({ action: "allow", account: "other", github: "Octo-Friend", github_id: "77" })).status, 409);

  // The friend manages their own account, and that opens nothing here.
  github.user = { id: 77, login: "Octo-Friend" };
  const f = browser(hub);
  const away = await f.post("/", { ...formOf((await f.go("/")).html, "/"), action: "github" });
  await f.go((await fetch(away.to, { redirect: "manual" })).headers.get("location"));
  const own = (await f.go("/settings")).html;
  assert.match(own, /You are <b>friend<\/b>/);
  assert.doesNotMatch(own, /People|name="account" required|as the owner/);
  const say = formOf(own, "/settings").secret;
  for (const p of [{ action: "allow", github: "x", github_id: "5" }, { action: "disallow", sure: "yes" }, { action: "look-up", github: "octo-friend" }])
    assert.match((await f.post("/settings", { ...p, secret: say, account: "me" })).html, /doesn&#39;t know this action/);
  assert.match((await f.post("/settings", { action: "delete-account", sure: "yes", token: hub.admin, secret: say, account: "me" })).html, /name of your account/);
  await f.post("/settings", { ...{ action: "create-key", form: newId(), name: "sneaky", days: "" }, secret: say, account: "me" });
  assert.match((await o.go("/settings")).html, /friend<\/td>[^]*?sneaky/, "an account in the form doesn't count");

  // An app that signed in with GitHub doesn't open the page either, and can be disconnected.
  const app = github.client("/app.json", ["https://app.example/cb"], { client_name: "Test app" });
  await hub.restart({ LOGIN_CLIENTS: app });
  const c = browser(hub);
  const q = { response_type: "code", client_id: app, redirect_uri: "https://app.example/cb", code_challenge: sha("v"), code_challenge_method: "S256" };
  const go = await c.post("/oauth/authorize", { ...c.fields((await c.go("/oauth/authorize?" + new URLSearchParams(q))).html), decision: "allow" });
  const code = new URL((await c.go((await fetch(go.to, { redirect: "manual" })).headers.get("location"))).to).searchParams.get("code");
  const { access_token } = await (await fetch(hub.url + "/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id: app, code, redirect_uri: q.redirect_uri, code_verifier: "v" }) })).json();
  assert.ok(await works(hub, access_token));
  assert.equal((await owner(hub, access_token)).last.status, 403);
  const id = idOf((await o.go("/settings")).html, "Test app");
  assert.match((await o.act({ action: "disconnect-app", account: "friend", id })).html, /Disconnect this app\?/);
  await o.act({ action: "disconnect-app", account: "friend", id, sure: "yes" });
  assert.ok(!(await works(hub, access_token)));

  assert.equal((await o.act({ action: "disallow", account: "friend", sure: "yes" })).status, 303);
  assert.match((await f.go("/")).html, /Sign in with GitHub/);
});

test("the owner is signed out after a while, and scripts can't guess the token either", async () => {
  const h = await startHub({ port: 18807, vars: { BROWSER_TTL_MS: 1500 } });
  const o = await owner(h);
  assert.match((await o.go("/settings")).html, /as the owner of this hub/);
  await sleep(1700);
  assert.match((await o.go("/settings")).html, /Sign in as owner/);
  for (let i = 0; i < 10; i++) assert.equal((await h.http("/admin/accounts", "wrong")).status, 403);
  assert.equal((await h.http("/admin/accounts", h.admin)).status, 429);
  await h.close();
});

test("the list says who answers, offers a sentence to copy, and folds away who is long silent", async () => {
  const h = await startHub({ port: 18808, vars: { OLDER_MS: 1500, PUBLIC_URL: "https://hub.example.com" } });
  const o = await owner(h);
  const empty = (await o.go("/")).html;
  assert.equal((empty.match(/<li>/g) ?? []).length, 3, "three steps");
  assert.ok(empty.includes("Join a2acloud as reviewer and keep listening.") && empty.includes("Create a key"));
  const { key, html } = await create(o, "me");
  assert.ok(html.includes(`connectorUrl=${encodeURIComponent("https://hub.example.com/mcp")}`));
  const s = await h.modern(key);
  await s.call("join", { name: "gone", about: "x" });
  await sleep(1600);
  const { as } = await s.call("join", { name: "builder", about: "<i>fixes</i>" });
  const other = (await s.call("join", { name: "asker" })).as;
  const part = async (from, to) => { const { html } = await o.go("/"); return html.slice(html.indexOf(from), to ? html.indexOf(to) : undefined); };
  assert.match(await part("<h2>Needs you", "<details>"), /builder.*Not listening.*data-copy="Ask builder on a2acloud to "/s);
  const older = await part("<details>");
  assert.match(older, /1 older session.*gone/s);
  assert.doesNotMatch(older, /data-copy="Ask/);
  await s.call("send", { as: other, to: "builder", body: "SECRET" });
  const waits = await part("<h2>Needs you");
  assert.match(waits, /1 message is waiting/);
  assert.ok(!waits.includes("SECRET") && !waits.includes("<i>fixes"));
  await s.call("listen", { as, seen: 1e9 });
  assert.match(await part("<h2>", "<h2>Needs you"), /<h2>Listening.*builder.*Working on a message/s);
  // No more than 60 words above the first session.
  const above = (await o.go("/")).html.split("<main")[1].split('<ul class="list">')[0].replace(/^[^>]*>|<[^>]+>/g, " ").trim().split(/\s+/);
  assert.ok(above.length <= 60, above.join(" "));
  // With a second account, names are said in full.
  const ben = await h.session((await create(o, "ben")).key);
  await ben.call("join", { name: "his" });
  await ben.close();
  assert.match((await o.go("/")).html, /data-copy="Ask me\/builder on a2acloud to "/);
  // Between the question and the answer, another session takes over the name.
  const question = formOf((await o.act({ action: "remove-session", account: "me", id: "me/builder" })).html, "/settings");
  await o.act({ action: "remove-session", account: "me", id: "me/builder", sure: "yes", since: question.since });
  const { as: again } = await s.call("join", { name: "builder" });
  assert.equal((await o.post("/settings", { ...question, action: "remove-session" })).status, 404);
  assert.ok((await s.call("listen", { as: again })).task);
  await s.close(); await h.close();
});

test("a mistyped address leads back, for a browser only", async () => {
  const at = async (accept) => { const r = await fetch(plain.url + "/acount", { headers: { accept } }); return [r.status, (await r.text()).includes('href="/"')]; };
  assert.deepEqual([await at("text/html"), await at("application/json")], [[404, true], [401, false]]);
});

const onNode = (process.env.RUNTIME ?? "node") === "node";

/** A request as a proxy, or a visitor, would send it. */
const raw = (h, method, headers, path = "/") => new Promise((done, fail) => {
  const r = request(h.url + path, { method, headers }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => done([res.statusCode, b])); });
  r.on("error", fail); r.end();
});

test("the page needs https, also behind a proxy, and says what is missing", { skip: !onNode && "needs another Host header" }, async () => {
  const via = { "x-forwarded-for": "203.0.113.9" };
  const token = /name="token"/;
  for (const headers of [{ host: "hub.example.com" }, { host: "hub.example.com", ...via }, { host: "127.0.0.1:8787", ...via }, { host: "127.0.0.1:8787", ...via, "x-forwarded-proto": "http" }]) {
    const [status, html] = await raw(plain, "GET", headers);
    assert.deepEqual([status, token.test(html), html.includes("PUBLIC_URL")], [403, false, true], JSON.stringify(headers));
    assert.equal((await raw(plain, "POST", headers))[0], 403);
  }
  const [status, html] = await raw(plain, "GET", { host: "hub.example.com:443", ...via, "x-forwarded-proto": "https" });
  assert.ok(status === 200 && token.test(html));

  const h = await startHub({ port: 18805, vars: { PUBLIC_URL: "https://hub.example.com" } });
  for (const host of ["hub.example.com", "127.0.0.1:8787"]) assert.match((await raw(h, "GET", { host, ...via }))[1], token);
  for (const headers of [{ host: "203.0.113.1:8787" }, { host: "hub.example.com", ...via, "x-forwarded-proto": "http" }]) assert.equal((await raw(h, "GET", headers))[0], 403);
  const before = h.log().length;
  for (const host of ["a@c", "a:b@c", "", "x/y", "[::"]) assert.equal((await raw(h, "GET", { host }, "/health"))[0], 200, host);
  assert.equal(h.log().length, before, "strangers can't fill the log");
  await h.close();
});

test("many wrong attempts at once don't get past the limit, and line breaks around the token don't matter", async () => {
  const h = await startHub({ port: 18806, vars: { ADMIN_TOKEN: hub.admin + "\n" } });
  assert.equal((await owner(h, hub.admin)).last.status, 303);
  assert.equal((await h.http("/admin/accounts", hub.admin)).status, 200);
  const b = browser(h);
  const f = formOf((await b.go("/")).html, "/");
  const all = await Promise.all(Array.from({ length: 60 }, () => b.post("/", { ...f, action: "owner", token: "wrong" })));
  assert.deepEqual([all.filter((r) => r.status === 403).length, all.filter((r) => r.status === 429).length], [10, 50]);
  await h.close();
});

test("the new key comes with the steps to use it, and messages are never shown", async () => {
  const o = await owner();
  const r = await create(o, "talk", "one");
  assert.ok(r.html.includes(`${plain.url}/mcp`) && !r.html.includes("claude.ai/customize") && r.html.includes(`Bearer ${r.key}`));
  assert.match(r.html, /only works on this computer/);
  assert.match((await o.act({ action: "create-key", account: "talk" })).html, /href="\/settings">Back/);
  const s = await plain.session(r.key);
  const [x, y] = await Promise.all(["x", "y"].map(async (name) => (await s.call("register", { name, description: "d" })).address));
  await s.call("send", { as: x, to: y, subject: "SECRET-S", body: "SECRET-B", context: "SECRET-C" });
  for (const at of ["/", "/settings"]) assert.doesNotMatch((await o.go(at)).html, /SECRET/);
  await s.close();
});

test("a hub with a short admin token says so", { skip: onNode && "the server doesn't start then" }, async () => {
  const h = await startHub({ port: 18804, vars: { ADMIN_TOKEN: "short" } });
  const r = await browser(h).go("/settings");
  assert.equal(r.status, 503);
  assert.match(r.html, /missing or too short/);
  await h.close();
});
