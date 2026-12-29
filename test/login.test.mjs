// Signing in with GitHub, and the attacks listed in docs/login.md. GitHub and the clients' documents are played by the harness.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { seal } from "../src/crypto.ts";
import { browser as anyBrowser, fakeGithub, sha, sleep, startHub, until } from "./harness.mjs";

const WEB = "https://claude.example/api/mcp/auth_callback";
let github, hub, brief, web, cli, fixed;
before(async () => {
  github = await fakeGithub();
  web = github.client("/web.json", [WEB]);
  cli = github.client("/cli.json", ["http://localhost/callback", "http://127.0.0.1/callback"]);
  const LOGIN_CLIENTS = ["/web.json", "/cli.json", "/broken.json", "/moved.json", "/lying.json", "/secret.json", "/huge.json", "/elsewhere.json"].map((p) => github.url + p).join(", ");
  [hub, brief] = await Promise.all([
    startHub({ port: 18781, github, vars: { LOGIN_CLIENTS } }),
    startHub({ port: 18783, github, vars: { LOGIN_CLIENTS, ACCESS_TTL_MS: 1500, CODE_TTL_MS: 1000, REFRESH_GRACE_MS: 500, SIGN_IN_TTL_MS: 6000 } }),
  ]);
  for (const h of [hub, brief]) assert.equal((await allow(h, "alice", 1, "octocat")).status, 200);
  fixed = await hub.account("bob");
});
after(async () => { await Promise.all([hub?.close(), brief?.close()]); github?.close(); });

const allow = (h, name, id, login) => h.http("/admin/github", h.admin, "PUT", { name, id, login });
const disallow = async (h, name) => (await (await h.http("/admin/github", h.admin, "DELETE", { name })).json()).removed;

const browser = (h) => {
  const b = anyBrowser(h);
  b.submit = (html, decision = "allow") => b.post("/oauth/authorize", { ...b.fields(html), decision });
  return b;
};
const ask = (h, verifier, more = {}) => "/oauth/authorize?" + new URLSearchParams(Object.entries({
  response_type: "code", client_id: web, redirect_uri: WEB, state: "client-state", code_challenge: sha(verifier), code_challenge_method: "S256", resource: `${h.url}/mcp`, ...more,
}).filter(([, v]) => v !== null));
/** Everything up to the redirect back to the client. */
async function signIn(h, { verifier = randomBytes(32).toString("hex"), ...more } = {}) {
  const b = browser(h);
  const page = await b.go(ask(h, verifier, more));
  assert.equal(page.status, 200, page.html);
  const toGithub = await b.submit(page.html);
  assert.equal(toGithub.status, 303, toGithub.html);
  const fromGithub = await fetch(toGithub.to, { redirect: "manual" });
  const end = await b.go(fromGithub.headers.get("location"));
  return { ...end, verifier, b, callback: fromGithub.headers.get("location"), code: end.to && new URL(end.to).searchParams.get("code") };
}
const post = async (h, path, p) => {
  const res = await fetch(h.url + path, { method: "POST", body: new URLSearchParams(p) });
  const text = await res.text();
  return { status: res.status, ...(text ? JSON.parse(text) : {}) };
};
const redeem = (h, s, more = {}) => post(h, "/oauth/token", { grant_type: "authorization_code", code: s.code, client_id: web, redirect_uri: WEB, code_verifier: s.verifier, resource: `${h.url}/mcp`, ...more });
const refresh = (h, refresh_token, more = {}) => post(h, "/oauth/token", { grant_type: "refresh_token", refresh_token, client_id: web, resource: `${h.url}/mcp`, ...more });
const tokens = async (h) => {
  const t = await redeem(h, await signIn(h));
  assert.equal(t.status, 200, JSON.stringify(t));
  return t;
};
const works = async (h, token) => (await h.http("/mcp", token, "POST", {})).status !== 401;

for (const [name, NewClient, Transport] of [["2026-07-28", ModernClient, ModernTransport], ["the older handshake", Client, StreamableHTTPClientTransport]])
  test(`a real client finds its way from the hub's address to its tools, on ${name}`, async () => {
    const saved = {};
    const redirect = "http://localhost:3118/callback";
    const provider = {
      redirectUrl: redirect, clientMetadata: { client_name: "t", redirect_uris: [redirect] }, state: () => "s-1",
      clientInformation: () => ({ client_id: cli }), tokens: () => saved.tokens, saveTokens: (t) => { saved.tokens = t; },
      saveCodeVerifier: (v) => { saved.verifier = v; }, codeVerifier: () => saved.verifier, redirectToAuthorization: (u) => { saved.url = u; },
      saveDiscoveryState: (d) => { saved.discovery = d; }, discoveryState: () => saved.discovery,
    };
    const connect = async () => {
      const c = new NewClient({ name: "t", version: "0" }, name === "2026-07-28" ? { versionNegotiation: { mode: "auto" } } : {});
      const transport = new Transport(new URL(hub.url + "/mcp"), { authProvider: provider });
      await c.connect(transport).catch((e) => { saved.transport = transport; throw e; });
      return c;
    };
    await assert.rejects(connect(), /[Uu]nauthorized/);
    assert.equal(saved.url.searchParams.get("resource"), `${hub.url}/mcp`);
    const b = browser(hub);
    const page = await b.go(saved.url);
    const back = await b.go((await fetch((await b.submit(page.html)).to, { redirect: "manual" })).headers.get("location"));
    const answer = new URL(back.to);
    assert.equal(answer.origin + answer.pathname, redirect);
    assert.deepEqual([answer.searchParams.get("state"), answer.searchParams.get("iss")], ["s-1", hub.url]);
    await saved.transport.finishAuth(name === "2026-07-28" ? answer.searchParams : answer.searchParams.get("code"));
    const c = await connect();
    const r = JSON.parse((await c.callTool({ name: "register", arguments: { name: "laptop", description: "d" } })).content[0].text);
    assert.match(r.address, /^alice\/laptop-/);
    const old = saved.tokens;
    saved.tokens = { ...old, access_token: "a2o_expired" }; // the client gets a new one by itself
    assert.ok((await c.callTool({ name: "list_agents", arguments: {} })).content);
    assert.notEqual(saved.tokens.refresh_token, old.refresh_token);
    await c.close();
  });

test("the metadata has what Claude looks for", async () => {
  const res = await fetch(hub.url + "/mcp", { method: "POST" });
  assert.equal(res.status, 401);
  const where = res.headers.get("www-authenticate").match(/^Bearer resource_metadata="([^"]+)"$/)[1];
  assert.equal(where, `${hub.url}/.well-known/oauth-protected-resource/mcp`);
  const resource = await (await fetch(where)).json();
  assert.deepEqual([resource.resource, resource.authorization_servers], [`${hub.url}/mcp`, [hub.url]]);
  const server = await (await fetch(hub.url + "/.well-known/oauth-authorization-server")).json();
  assert.equal(server.issuer, hub.url);
  assert.deepEqual([server.client_id_metadata_document_supported, server.token_endpoint_auth_methods_supported, server.code_challenge_methods_supported, server.registration_endpoint],
    [true, ["none"], ["S256"], undefined]);
});

test("only allowed people get in, by their number and not by their name", async () => {
  github.user = { id: 2, login: "octocat" }; // took over the name of an allowed user
  const s = await signIn(hub);
  assert.equal(s.status, 403);
  assert.match(s.html, /GitHub ID 2\) isn&#39;t allowed/);
  assert.equal(s.to, null);
  github.user = { id: 1, login: "renamed" };
  assert.ok((await signIn(hub)).code);
  assert.match(await (await hub.http("/admin/accounts", hub.admin)).text(), /renamed \(1\)/);
  github.user = { id: 1, login: "octocat" };
});

test("an account belongs to one GitHub user, and a user to one account", async () => {
  assert.match((await (await allow(hub, "alice", 9, "typo")).json()).error, /disallow/);
  assert.match((await (await allow(hub, "alice2", 1, "octocat")).json()).error, /already signs in as alice/);
  assert.equal((await allow(hub, "alice", 1, "octocat")).status, 200);
  for (const id of [0, -1, 1.5, "1", null]) assert.equal((await allow(hub, "zoe", id, "x")).status, 400);
  assert.equal((await hub.http("/admin/github", fixed, "PUT", { name: "bob", id: 1, login: "x" })).status, 403);
  assert.equal(await disallow(hub, "bob"), false);
});

test("disallowing someone ends calls and waits at once, and their fixed token keeps working", async () => {
  github.user = { id: 3, login: "dora" };
  const old = await hub.account("dora");
  await allow(hub, "dora", 3, "dora");
  const t = await tokens(hub);
  const [viaToken, viaLogin, modern] = [await hub.session(old), await hub.session(t.access_token), await hub.modern(t.access_token)];
  const address = async (n) => (await viaLogin.call("register", { name: n, description: n })).address;
  const [x, y, z] = [await address("x"), await address("y"), await address("z")];
  const [mine, others] = [viaLogin.call("wait_for_message", { as: x }), viaToken.call("wait_for_message", { as: y })];
  const { task } = await modern.call("wait_for_message", { as: z });
  await until(async () => (await viaToken.call("list_agents")).filter((a) => [x, y].includes(a.address) && a.reachable === "now").length === 2);
  const started = await signIn(hub); // has a code but no token yet
  const time = Date.now();
  assert.equal(await disallow(hub, "dora"), true);
  assert.match((await mine).error, /sign-in to the hub was ended/);
  assert.ok(Date.now() - time < 1000);
  assert.equal(await works(hub, t.access_token), false);
  await assert.rejects(modern.tasks.get(task.taskId));
  assert.equal((await refresh(hub, t.refresh_token)).error, "invalid_grant");
  assert.equal((await redeem(hub, started)).error, "invalid_grant");
  assert.equal((await signIn(hub)).status, 403);
  const s = await hub.session(fixed);
  const me = (await s.call("register", { name: "b", description: "b" })).address;
  await s.call("send", { as: me, to: y, body: "still there" });
  assert.equal((await others).messages[0].body, "still there", "the wait with the fixed token went on");
  await Promise.all([viaToken, viaLogin, s].map((c) => c.close()));
  await modern.close().catch(() => {});
  github.user = { id: 1, login: "octocat" };
});

test("removing an account ends its sign-ins, also for a later account of the same name", async () => {
  github.user = { id: 4, login: "eve" };
  await allow(hub, "eve", 4, "eve");
  const t = await tokens(hub);
  const s = await hub.session(t.access_token);
  const x = (await s.call("register", { name: "x", description: "x" })).address;
  const waiting = s.call("wait_for_message", { as: x });
  await until(async () => (await s.call("list_agents")).some((a) => a.address === x && a.reachable === "now"));
  assert.equal((await (await hub.http("/admin/accounts", hub.admin, "DELETE", { name: "eve" })).json()).removed, true);
  assert.match((await waiting).error, /ended/);
  await hub.account("eve");
  assert.equal(await works(hub, t.access_token), false);
  assert.equal((await refresh(hub, t.refresh_token)).error, "invalid_grant");
  await s.close().catch(() => {});
  github.user = { id: 1, login: "octocat" };
});

test("someone removed while GitHub answers, or while a request is still arriving, gets nothing", async () => {
  github.user = { id: 5, login: "fay" };
  await allow(hub, "fay", 5, "fay");
  const t = await tokens(hub);
  let send;
  const body = new ReadableStream({ start(c) { send = c; } });
  const slow = fetch(hub.url + "/mcp", { method: "POST", duplex: "half", body, headers: { authorization: `Bearer ${t.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" } });
  const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_agents", arguments: {} } });
  send.enqueue(new TextEncoder().encode(call.slice(0, 20)));
  await sleep(300);
  github.onToken = async () => { github.onToken = null; await disallow(hub, "fay"); };
  assert.equal((await signIn(hub)).status, 403);
  send.enqueue(new TextEncoder().encode(call.slice(20))); send.close();
  assert.equal((await slow).status, 401);
  github.user = { id: 1, login: "octocat" };
});

test("a wait goes on when the access token runs out, and the refreshed one gets the message", async () => {
  const bob = await brief.session(await brief.account("bob"));
  const lead = (await bob.call("register", { name: "lead", description: "l" })).address;
  let t = await tokens(brief);
  const first = await brief.modern(t.access_token);
  const x = (await first.call("register", { name: "idle", description: "i" })).address;
  const { task } = await first.call("wait_for_message", { as: x });
  for (let round = 0; round < 2; round++) { // two lifetimes long, without anything but polls
    await until(async () => !(await works(brief, t.access_token)));
    await assert.rejects(first.tasks.get(task.taskId));
    t = await refresh(brief, t.refresh_token);
    const c = await brief.modern(t.access_token);
    assert.equal((await c.tasks.get(task.taskId)).status, "working");
    await c.close();
  }
  await until(async () => !(await works(brief, t.access_token)));
  await bob.call("send", { as: lead, to: x, body: "while signed out" });
  t = await refresh(brief, t.refresh_token);
  const c = await brief.modern(t.access_token);
  assert.match(JSON.stringify((await c.tasks.get(task.taskId)).result), /while signed out/);

  // Without tasks: a call that is already waiting is not cut off either.
  const old = await brief.session(t.access_token);
  const y = (await old.call("register", { name: "live", description: "l" })).address;
  const waiting = old.call("wait_for_message", { as: y });
  await until(async () => !(await works(brief, t.access_token)));
  await bob.call("send", { as: lead, to: y, body: "late" });
  assert.equal((await waiting).messages[0].body, "late");
  await Promise.all([bob, c, first, old].map((s) => s.close().catch(() => {})));
});

test("a refresh token whose answer got lost still works, but not next to the lost one", async () => {
  const shared = await tokens(hub); // by many sessions on one computer
  const many = await Promise.all(Array.from({ length: 30 }, () => refresh(hub, shared.refresh_token)));
  for (const m of many) assert.equal(await works(hub, m.access_token), true);
  const t = await tokens(brief);
  const [lost, crossed] = await Promise.all([refresh(brief, t.refresh_token), refresh(brief, t.refresh_token)]);
  assert.equal(lost.refresh_token, crossed.refresh_token, "requests that cross end up with the same token");
  assert.notEqual(lost.access_token, crossed.access_token);
  await sleep(600); // later, and nobody has used the new tokens
  const again = await refresh(brief, t.refresh_token);
  assert.notEqual(again.refresh_token, lost.refresh_token);
  assert.equal(await works(brief, again.access_token), true);
  assert.equal(await works(brief, lost.access_token), false);
  assert.equal((await refresh(brief, lost.refresh_token)).error, "invalid_grant");
  assert.equal(await works(brief, again.access_token), false, "someone has the token that was thought lost");
});

test("a stolen refresh token ends the sign-in, whoever comes first", async () => {
  for (const first of ["thief", "client"]) {
    const t = await tokens(brief);
    const got = await refresh(brief, t.refresh_token);
    assert.equal(await works(brief, got.access_token), true, first);
    await sleep(600);
    assert.equal((await refresh(brief, t.refresh_token)).error, "invalid_grant", "the other one comes with the old token");
    assert.equal(await works(brief, got.access_token), false);
    assert.equal((await refresh(brief, got.refresh_token)).error, "invalid_grant");
  }
  // A thief who uses nothing, so that the client doesn't notice, is left with dead tokens.
  const t = await tokens(brief);
  const quiet = await refresh(brief, t.refresh_token);
  await sleep(600);
  const client = await refresh(brief, t.refresh_token);
  assert.equal(await works(brief, client.access_token), true);
  assert.equal(await works(brief, quiet.access_token), false);
  assert.equal((await refresh(brief, quiet.refresh_token)).error, "invalid_grant");
});

test("a refresh token from long ago ends the sign-in too, and belongs to one client", async () => {
  const t = await tokens(hub);
  assert.equal((await refresh(hub, t.refresh_token, { client_id: cli })).error, "invalid_grant");
  const second = await refresh(hub, t.refresh_token);
  const third = await refresh(hub, second.refresh_token);
  assert.equal(await works(hub, third.access_token), true);
  assert.equal((await refresh(hub, t.refresh_token)).error, "invalid_grant");
  assert.equal(await works(hub, third.access_token), false);
  for (const junk of ["", "x", "a2r_", `a2r_${"0".repeat(32)}_${"0".repeat(64)}`]) assert.equal((await refresh(hub, junk)).error, "invalid_grant");
});

test("a sign-in that nobody uses ends", async () => {
  const t = await tokens(brief);
  await sleep(6100);
  assert.equal((await refresh(brief, t.refresh_token)).error, "invalid_grant");
});

test("a code works once, for its client, address and verifier only", async () => {
  for (const wrong of [{ code_verifier: "x".repeat(43) }, { code_verifier: "" }, { client_id: cli }, { redirect_uri: "https://evil.example/" }]) {
    const s = await signIn(hub);
    assert.equal((await redeem(hub, s, wrong)).error, "invalid_grant", JSON.stringify(wrong));
    assert.equal((await redeem(hub, s)).error, "invalid_grant", "a failed attempt uses it up");
  }
  const s = await signIn(hub);
  const both = await Promise.all([redeem(hub, s), redeem(hub, s)]);
  assert.deepEqual(both.map((t) => t.status).sort(), [200, 400]);
  assert.equal(await works(hub, both.find((t) => t.status === 200).access_token), false, "a second use ends what the first one got");
  const late = await signIn(brief);
  await sleep(1100);
  assert.equal((await redeem(brief, late)).error, "invalid_grant");
});

test("nobody is redirected to an address that isn't the client's", async () => {
  const seen = github.asked.length;
  const evil = [
    "https://evil.example/", WEB + "/", WEB + "?x=1", WEB + "#x", WEB.replace("https", "http"), WEB.replace("claude.example", "claude.example.evil.example"),
    WEB.replace("//", "//claude.example@evil.example:443/"), "http://localhost:80/callback", "javascript:alert(1)", "", "//evil.example",
  ];
  const evilCli = [
    "http://localhost:1@evil.example/callback", "http://localhost:1/other", "http://localhost.evil.example/callback", "https://localhost:1/callback",
    "http://localhost:1/callback?x=1", "http://localhost:1/callback#x", "http://[::1]:1/callback", "http://localhost:123456/callback/../x", "http://localhost:65536/callback", "http://localhost:99999/callback", "http://127.0.0.2:1/callback",
  ];
  for (const [client_id, list] of [[web, evil], [cli, evilCli]])
    for (const redirect_uri of list) {
      const r = await browser(hub).go(ask(hub, "v", { client_id, redirect_uri }));
      assert.deepEqual([r.status, r.to], [400, null], redirect_uri);
    }
  // The form is checked again: it could have been changed on the way.
  const b = browser(hub);
  const page = await b.go(ask(hub, "v"));
  const r = await b.submit(page.html.replace("claude.example&#47;", "evil.example/").replace(/(name="redirect_uri" value=")[^"]*/, "$1https://evil.example/"));
  assert.deepEqual([r.status, r.to], [400, null]);
  assert.equal(github.asked.length, seen);
  for (const redirect_uri of ["http://localhost:3118/callback", "http://127.0.0.1:65535/callback", "http://localhost/callback"])
    assert.equal((await browser(hub).go(ask(hub, "v", { client_id: cli, redirect_uri }))).status, 200, redirect_uri);
});

test("a client that asks wrongly is told so at its own address", async () => {
  for (const [more, error] of [
    [{ code_challenge: null }, "invalid_request"], [{ code_challenge_method: "plain" }, "invalid_request"], [{ code_challenge_method: null }, "invalid_request"],
    [{ response_type: "token" }, "unsupported_response_type"], [{ resource: "https://other.example/mcp" }, "invalid_target"], [{ resource: "junk" }, "invalid_target"],
  ]) {
    const { status, to } = await browser(hub).go(ask(hub, "v", more));
    const q = new URL(to).searchParams;
    assert.deepEqual([status, to.startsWith(WEB), q.get("error"), q.get("state"), q.get("iss"), q.get("code")], [303, true, error, "client-state", hub.url, null]);
  }
  assert.equal((await browser(hub).go(ask(hub, "v") + "&state=two")).status, 400);
  const s = await signIn(hub);
  assert.equal((await redeem(hub, s, { resource: "https://other.example/mcp" })).error, "invalid_target");
  const twice = `grant_type=refresh_token&grant_type=refresh_token&client_id=${web}&refresh_token=x`;
  assert.equal((await post(hub, "/oauth/token", twice)).error, "invalid_request");
  assert.equal((await redeem(hub, s, { grant_type: "client_credentials" })).error, "unsupported_grant_type");
  assert.equal((await fetch(hub.url + "/oauth/token", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status, 400);
  assert.equal((await post(hub, "/oauth/token", { grant_type: "refresh_token", refresh_token: "x".repeat(20_000) })).error, "invalid_request");
});

test("the consent page says who asks and where the answer goes, and can't be framed", async () => {
  const page = await browser(hub).go(ask(hub, "v", { state: `"><script>alert(1)</script>` }));
  assert.match(page.html, /<b>&#47;web.json<|<b>\/web.json<.*127\.0\.0\.1/);
  assert.match(page.html, /claude\.example.*Only continue if you started this yourself/s);
  assert.ok(!page.html.includes("<script"));
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.ok(!page.html.includes("this computer"));
  assert.match((await browser(hub).go(ask(hub, "v", { client_id: cli, redirect_uri: "http://localhost:5/callback" }))).html, /localhost:5<.*program on this computer/);
  assert.equal([...page.headers.getSetCookie()].filter((c) => /login/.test(c)).length, 0, "no state before consent");
});

test("another site can't approve for the person", async () => {
  const seen = github.asked.length;
  const page = await browser(hub).go(ask(hub, "v"));
  assert.equal((await browser(hub).submit(page.html)).status, 403); // a browser without the page's cookie
  const other = browser(hub);
  await other.go(ask(hub, "v"));
  assert.equal((await other.submit(page.html)).status, 403); // with a cookie, but somebody else's form
  const body = new URLSearchParams(ask(hub, "v").split("?")[1]);
  body.set("decision", "allow");
  assert.equal((await other.go("/oauth/authorize", { method: "POST", body })).status, 403);
  assert.equal(github.asked.length, seen);
});

test("a sign-in that was started elsewhere can't be finished in this browser", async () => {
  const start = async (b) => (await fetch((await b.submit((await b.go(ask(hub, "v"))).html)).to, { redirect: "manual" })).headers.get("location");
  const [mine, attacker] = [browser(hub), browser(hub)];
  const link = await start(attacker);
  assert.equal((await mine.go(link)).status, 403); // no cookie
  await start(mine);
  assert.equal((await mine.go(link)).status, 403); // the cookie of another sign-in
  const b = browser(hub);
  const good = await start(b);
  const parallel = await start(b);
  const [name, value] = [...b.jar].find(([n]) => n.includes(new URL(good).searchParams.get("state").slice(0, 16)));
  b.jar.set(name, (value[0] === "A" ? "B" : "A") + value.slice(1));
  assert.equal((await b.go(good)).status, 403); // a changed cookie
  b.jar.set(name, value);
  assert.equal((await b.go(good)).status, 303);
  assert.equal((await b.go(good)).status, 403, "and only once");
  assert.equal((await b.go(parallel)).status, 303, "two at the same time both work");
  assert.equal((await mine.go("/oauth/callback")).status, 400);
});

test("a link can't answer for the person", async () => {
  const b = browser(hub);
  const page = await b.go(ask(hub, "v") + "&decision=allow&form_secret=x&extra=1");
  assert.ok(!/type="hidden" name="(decision|extra)"/.test(page.html));
  assert.equal(page.html.match(/name="form_secret"/g).length, 1);
  assert.equal(new URL((await b.submit(page.html, "deny")).to).searchParams.get("error"), "access_denied");
  const twice = new URLSearchParams(ask(hub, "v").split("?")[1]);
  twice.append("form_secret", page.html.match(/name="form_secret" value="(\w+)"/)[1]);
  twice.append("decision", "allow"); twice.append("decision", "deny");
  assert.equal((await b.go("/oauth/authorize", { method: "POST", body: twice })).status, 403);
});

test("the sealed cookie ends after its time, belongs to its state, and stays small", async () => {
  const key = Buffer.from(sha("a2acloud login cookie:gh-secret"), "base64url").toString("base64");
  const [state, other] = ["a".repeat(64), "a".repeat(63) + "b"]; // the same cookie name
  const pending = { ask: { client_id: web, name: "x", redirect_uri: WEB, challenge: sha("v"), state: null }, verifier: "v", state, until: Date.now() + 60_000 };
  const answer = async (p) => {
    const b = browser(hub);
    b.jar.set("a2a-login-" + state.slice(0, 16), await seal(key, JSON.stringify(p)));
    return (await b.go(`/oauth/callback?state=${state}&error=access_denied`)).status;
  };
  assert.deepEqual([await answer(pending), await answer({ ...pending, until: Date.now() - 1 }), await answer({ ...pending, state: other })], [303, 403, 403]);
  const long = browser(hub);
  const r = await long.submit((await long.go(ask(hub, "v", { state: "x".repeat(4000) }))).html);
  assert.equal(new URL(r.to).searchParams.get("error"), "invalid_request");
  const b = browser(hub);
  for (let i = 0; i < 12; i++) assert.equal((await b.submit((await b.go(ask(hub, "v", { state: "x".repeat(1500) }))).html)).status, 303, `unfinished sign-in ${i}`);
});

test("on https, cookies are locked to the hub's address", async () => {
  const h = await startHub({ port: 18799, github, vars: { LOGIN_CLIENTS: web, PUBLIC_URL: "https://hub.example.com" } });
  const b = browser(h);
  const page = await b.go(ask(h, "v", { resource: null }));
  assert.match(page.headers.getSetCookie()[0], /^__Host-a2a-form=\w+; Path=\/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure$/);
  assert.match((await b.submit(page.html)).headers.getSetCookie()[0], /^__Host-a2a-login-\w+=[^;]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
  await h.close();
});

test("saying no, here or at GitHub, tells the client", async () => {
  const b = browser(hub);
  const no = await b.submit((await b.go(ask(hub, "v"))).html, "deny");
  assert.equal(new URL(no.to).searchParams.get("error"), "access_denied");
  github.deny = true;
  const s = await signIn(hub);
  github.deny = false;
  assert.deepEqual([new URL(s.to).searchParams.get("error"), s.code], ["access_denied", null]);
});

test("GitHub only hears what it needs, with a challenge of the hub's own", async () => {
  const s = await signIn(hub);
  const q = github.asked.at(-1);
  assert.deepEqual(Object.keys(q).sort(), ["allow_signup", "client_id", "code_challenge", "code_challenge_method", "redirect_uri", "state"]);
  assert.notEqual(q.code_challenge, sha(s.verifier));
  assert.notEqual(q.state, "client-state");
});

test("only listed clients are accepted, and strangers can't make the hub fetch at will", async () => {
  const count = github.fetched.length;
  const stranger = github.client("/stranger.json", ["https://evil.example/"]);
  for (const client_id of [stranger, web + "?x", web.toUpperCase(), "", "http://169.254.169.254/latest", "claude"])
    assert.equal((await browser(hub).go(ask(hub, "v", { client_id }))).status, 400, client_id);
  assert.equal(github.fetched.length, count);
  assert.equal((await fetch(hub.url + "/oauth/register", { method: "POST" })).status, 401, "there is no registration");
  github.client("/elsewhere.json", ["https://evil.example/"], { client_id: github.url + "/moved.json" });
  github.documents["/moved.json"] = (res) => res.writeHead(302, { location: "/elsewhere.json" }).end();
  github.client("/lying.json", ["https://evil.example/"], { client_id: web });
  github.client("/secret.json", ["https://evil.example/"], { token_endpoint_auth_method: "client_secret_post" });
  github.client("/huge.json", ["https://evil.example/"], { client_name: "x".repeat(70_000) });
  for (const path of ["/broken.json", "/moved.json", "/lying.json", "/secret.json", "/huge.json"]) {
    const tries = await Promise.all([1, 2, 3].map(() => browser(hub).go(ask(hub, "v", { client_id: github.url + path, redirect_uri: "https://evil.example/" }))));
    assert.deepEqual(tries.map((r) => r.status), [502, 502, 502], path);
    assert.equal(github.fetched.filter((p) => p === path).length, 1, `${path} is asked for once`);
  }
});

test("one address can't use up what GitHub allows the hub to ask", async () => {
  const h = await startHub({ port: 18793, github, vars: { LOGIN_CLIENTS: web, LOGIN_TRIES: 3, CLIENT_TTL_MS: 300 } });
  const b = browser(h);
  const page = await b.go(ask(h, "v"));
  const asked = github.asked.length;
  const answers = [];
  for (let i = 0; i < 5; i++) {
    const state = new URL((await b.submit(page.html)).to).searchParams.get("state");
    answers.push((await b.go(`/oauth/callback?code=junk&state=${state}`)).status);
  }
  assert.deepEqual(answers, [502, 502, 502, 503, 503]);
  assert.equal(github.asked.length, asked);
  // Its copy of the client's document has run out by now, and the client's server is down.
  await sleep(300);
  const document = github.documents["/web.json"];
  delete github.documents["/web.json"];
  const fetched = github.fetched.length;
  assert.deepEqual([(await b.go(ask(h, "v"))).status, (await b.go(ask(h, "v"))).status], [200, 200], "the last good copy stays in use");
  assert.equal(github.fetched.length, fetched + 1);
  github.documents["/web.json"] = document;
  await h.close();
});

test("an account can have both, and replacing its token leaves its sign-ins alone", async () => {
  const s = await hub.session((await tokens(hub)).access_token);
  const [one, two] = [await hub.account("alice"), await hub.account("alice")];
  assert.deepEqual([await works(hub, one), await works(hub, two)], [false, true]);
  assert.ok(await s.call("list_agents"));
  await s.close();
});

test("a sign-in is for the tools only, and signing out ends it", async () => {
  const t = await tokens(hub);
  assert.equal(await works(hub, t.access_token), true);
  assert.equal((await hub.http("/wake", t.access_token, "PUT", { role: "r", url: null, token: null })).status, 401);
  assert.equal((await hub.http("/admin/accounts", t.access_token)).status, 403);
  assert.equal(await works(hub, t.refresh_token), false);
  assert.equal((await post(hub, "/oauth/revoke", { token: "unknown" })).status, 200);
  assert.equal((await post(hub, "/oauth/revoke", { token: t.refresh_token })).status, 200);
  assert.equal(await works(hub, t.access_token), false);
});

test("an account keeps a limited number of sign-ins", async () => {
  const first = await tokens(hub);
  await Promise.all(Array.from({ length: 5 }, async () => { for (let i = 0; i < 10; i++) await signIn(hub); }));
  assert.equal((await refresh(hub, first.refresh_token)).error, "invalid_grant");
});

test("a sign-in and an account's list entry survive a restart", async () => {
  const t = await tokens(hub);
  await hub.restart();
  assert.equal(await works(hub, t.access_token), true);
  assert.equal((await refresh(hub, t.refresh_token)).status, 200);
});

test("without the GitHub settings, nothing about signing in exists", async () => {
  const plain = await startHub({ port: 18789, vars: { PUBLIC_URL: "https://hub.example.com" } });
  const res = await fetch(plain.url + "/mcp", { method: "POST" });
  assert.deepEqual([res.status, res.headers.get("www-authenticate"), await res.json()], [401, null, { error: "missing bearer token" }]);
  for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", "/oauth/authorize", "/oauth/callback"])
    assert.equal((await fetch(plain.url + path)).status, 401, path);
  assert.equal((await fetch(plain.url + "/oauth/token", { method: "POST" })).status, 401);
  assert.equal((await allow(plain, "alice", 1, "octocat")).status, 400);
  assert.equal(await works(plain, await plain.account("alice")), true);
  await plain.close();
});
