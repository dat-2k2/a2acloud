// What only the server version has: startup checks, the file on disk, request limits and the command line.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { browser, fakeGithub, startHub, until } from "./harness.mjs";

const skip = (process.env.RUNTIME ?? "node") !== "node" && "server version only";
const run = (args, env) => promisify(execFile)("node", args, { env: { PATH: process.env.PATH, ...env } }).catch((e) => e);

test("the server refuses to start with a missing or weak admin token, or a bad wake key", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "a2a-"));
  for (const env of [{}, { ADMIN_TOKEN: "change-me" }, { ADMIN_TOKEN: "a".repeat(64) }, { ADMIN_TOKEN: "0123456789abcdef".repeat(4), WAKE_KEY: "short" }]) {
    const r = await run(["src/server.ts"], { ...env, DATA_DIR: dir, PORT: "18599" });
    assert.equal(r.code, 1, JSON.stringify(env));
    assert.match(r.stderr, /openssl rand/);
  }
  rmSync(dir, { recursive: true });
});

test("command line, limits, and no secrets in the file", { skip }, async () => {
  const hub = await startHub({ port: 18777 });
  const cli = (...args) => run(["src/cli.ts", ...args], { ADMIN_TOKEN: hub.admin, HUB_URL: hub.url });
  const token = (await cli("add", "alice", "--days", "30")).stdout.match(/a2a_[0-9a-f]{64}/)[0];
  assert.equal((await hub.http("/mcp", token, "GET")).status, 405);
  assert.match((await cli("add", "alice")).stderr, /already exists/);
  for (const wrong of [["--day", "30"], ["30"], ["--days", "soon"], ["--days", "0"]]) assert.match((await cli("add", "carol", ...wrong)).stderr, /Usage/);
  assert.ok(!(await cli("list")).stdout.includes("carol"));
  const next = (await cli("replace", "alice")).stdout.match(/a2a_[0-9a-f]{64}/)[0];
  assert.equal((await hub.http("/mcp", token, "POST", {})).status, 401);
  assert.match((await cli("list")).stdout, /alice/);
  assert.equal((await hub.http("/mcp", next, "POST", { x: "y".repeat(1_100_000) })).status, 413);
  assert.equal((await fetch(hub.url + "/health")).status, 200);
  const file = readFileSync(join(hub.dir, "hub.db")).toString("latin1") + readFileSync(join(hub.dir, "hub.db-wal")).toString("latin1");
  assert.ok(file.includes("alice") && !file.includes(next));
  assert.match((await cli("remove", "alice")).stdout, /Removed/);
  assert.equal((await hub.http("/mcp", next, "POST", {})).status, 401);
  await hub.close();
});

test("the server refuses to start with half of the settings for signing in", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "a2a-"));
  const good = { ADMIN_TOKEN: "0123456789abcdef".repeat(4), DATA_DIR: dir, PORT: "18599", PUBLIC_URL: "https://hub.example.com", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b" };
  for (const bad of [{ GITHUB_CLIENT_ID: "" }, { GITHUB_CLIENT_SECRET: "" }, { PUBLIC_URL: "" }, { PUBLIC_URL: "http://hub.example.com" }, { PUBLIC_URL: "https://hub.example.com/hub" },
    { PUBLIC_URL: "https://user@hub.example.com" }, { PUBLIC_URL: "hub.example.com" }, { LOGIN_CLIENTS: "http://client.example/x" }]) {
    const r = await run(["src/server.ts"], { ...good, ...bad });
    assert.equal(r.code, 1, JSON.stringify(bad));
    assert.match(r.stderr, /GITHUB_CLIENT_SECRET|PUBLIC_URL|LOGIN_CLIENTS/);
  }
  rmSync(dir, { recursive: true });
});

test("tries at GitHub are counted for each network, and an app that is no longer listed is out", { skip }, async () => {
  const github = await fakeGithub();
  const client = github.client("/c.json", ["https://c.example/cb"]);
  const dir = mkdtempSync(join(tmpdir(), "a2a-"));
  let hub = await startHub({ port: 18775, dir, github, vars: { LOGIN_CLIENTS: client, LOGIN_TRIES: 2 } });
  const b = browser(hub);
  const ask = { response_type: "code", client_id: client, redirect_uri: "https://c.example/cb", code_challenge: createHash("sha256").update("v").digest("base64url"), code_challenge_method: "S256" };
  const start = async () => (await b.post("/oauth/authorize", { ...b.fields((await b.go("/oauth/authorize?" + new URLSearchParams(ask))).html), decision: "allow" })).to;
  const junk = async (from) => (await b.go(`/oauth/callback?code=x&state=${new URL(await start()).searchParams.get("state")}`, { headers: { "x-forwarded-for": from } })).status;
  assert.deepEqual([await junk("1.1.1.1, 9.9.9.9"), await junk("2.2.2.2, 9.9.9.9"), await junk("3.3.3.3, 9.9.9.9")], [502, 502, 503], "what the client itself wrote doesn't count");
  assert.deepEqual([await junk("2001:db8::1"), await junk("2001:db8:0:0:5::2"), await junk("2001:db8::ffff:3")], [502, 502, 503]);
  assert.equal(await junk("2001:db8:0:1::1"), 502);

  await hub.http("/admin/github", hub.admin, "PUT", { name: "ann", id: 1, login: "octocat" });
  const back = await b.go((await fetch(await start(), { redirect: "manual" })).headers.get("location"));
  const exchange = async (p) => (await fetch(`${hub.url}/oauth/token`, { method: "POST", body: new URLSearchParams({ client_id: client, ...p }) })).json();
  const t = await exchange({ grant_type: "authorization_code", code: new URL(back.to).searchParams.get("code"), redirect_uri: ask.redirect_uri, code_verifier: "v" });
  assert.notEqual((await hub.http("/mcp", t.access_token, "POST", {})).status, 401);
  // Seen by a version that knows nothing about sign-ins, which removed the account.
  const db = new DatabaseSync(join(dir, "hub.db"));
  const rows = () => db.prepare("SELECT count(*) n FROM sign_ins").get().n;
  assert.equal(rows(), 1);
  await hub.stop();
  hub = await startHub({ port: 18775, dir, github, vars: { LOGIN_CLIENTS: "https://other.example/c" } });
  assert.equal((await hub.http("/mcp", t.access_token, "POST", {})).status, 401);
  assert.equal((await exchange({ grant_type: "refresh_token", refresh_token: t.refresh_token })).error, "invalid_grant");
  await hub.stop();
  db.exec("DELETE FROM accounts");
  hub = await startHub({ port: 18775, dir, github, vars: { LOGIN_CLIENTS: client } });
  assert.equal(rows(), 0);
  db.close();
  await hub.close();
  github.close();
});

test("an old database gets sign-ins, the command line manages them, and no token is in the file", { skip }, async () => {
  // As version 0.1 made it.
  const dir = mkdtempSync(join(tmpdir(), "a2a-"));
  const old = new DatabaseSync(join(dir, "hub.db"));
  const token = "a2a_" + "5".repeat(64);
  old.exec("CREATE TABLE accounts (name TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE)");
  old.prepare("INSERT INTO accounts VALUES ('old', ?)").run(createHash("sha256").update(token).digest("base64"));
  old.close();
  const github = await fakeGithub();
  const client = github.client("/c.json", ["https://c.example/cb"]);
  const hub = await startHub({ port: 18779, dir, github, vars: { LOGIN_CLIENTS: client } });
  assert.notEqual((await hub.http("/mcp", token, "POST", {})).status, 401);

  Object.assign(github.users, { octocat: { id: 1, login: "octocat", type: "User", name: "Mona" }, acme: { id: 7, login: "acme", type: "Organization" } });
  const cli = (...args) => run(["src/cli.ts", ...args], { ADMIN_TOKEN: hub.admin, HUB_URL: hub.url, GITHUB_API_URL: github.url });
  assert.match((await cli("allow", "old", "octocat")).stderr, /--yes/, "asks first");
  assert.match((await cli("allow", "old", "nobody", "--yes")).stderr, /no GitHub user/);
  assert.match((await cli("allow", "old", "acme", "--yes")).stderr, /not a person/);
  for (const wrong of [["allow", "old"], ["allow", "old", "octocat", "--days", "3"], ["disallow"], ["disallow", "old", "x"], ["remove", "old", "--yes"]]) assert.match((await cli(...wrong)).stderr, /Usage/);
  assert.ok(!(await cli("list")).stdout.includes("octocat"));
  assert.match((await cli("allow", "old", "octocat", "--yes")).stdout, /Mona, GitHub ID 1, [^]*octocat can now sign in as old/);
  assert.match((await cli("list")).stdout, /octocat \(1\)/);

  // A sign-in by hand.
  const ask = new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: "https://c.example/cb", code_challenge: createHash("sha256").update("v").digest("base64url"), code_challenge_method: "S256" });
  const page = await fetch(`${hub.url}/oauth/authorize?${ask}`);
  const go = (url, cookie, init) => fetch(url, { redirect: "manual", headers: { cookie }, ...init });
  ask.set("form_secret", (await page.text()).match(/name="form_secret" value="(\w+)"/)[1]);
  ask.set("decision", "allow");
  const first = await go(`${hub.url}/oauth/authorize`, page.headers.get("set-cookie").split(";")[0], { method: "POST", body: ask });
  const cookie = first.headers.get("set-cookie").split(";")[0];
  const back = await go((await go(first.headers.get("location"))).headers.get("location"), cookie);
  const code = new URL(back.headers.get("location")).searchParams.get("code");
  const exchange = async (p) => (await fetch(`${hub.url}/oauth/token`, { method: "POST", body: new URLSearchParams({ client_id: client, ...p }) })).json();
  const one = await exchange({ grant_type: "authorization_code", code, redirect_uri: "https://c.example/cb", code_verifier: "v" });
  const two = await exchange({ grant_type: "refresh_token", refresh_token: one.refresh_token });

  // The fixed token's end date says nothing about the sign-in.
  const db = new DatabaseSync(join(dir, "hub.db"));
  db.exec("UPDATE api_keys SET expires_at = 1");
  assert.equal((await hub.http("/mcp", token, "POST", {})).status, 401);
  const s = await hub.session(two.access_token);
  const address = (await s.call("register", { name: "x", description: "x" })).address;
  const waiting = s.call("wait_for_message", { as: address });
  await until(async () => (await s.call("list_agents"))[0].reachable === "now");
  const file = ["hub.db", "hub.db-wal"].map((f) => readFileSync(join(dir, f)).toString("latin1")).join("");
  for (const secret of [code, one.access_token, one.refresh_token, two.access_token, two.refresh_token, "gho_", "gh-secret"]) {
    assert.ok(secret && !file.includes(secret), secret);
    assert.ok(!hub.log().includes(secret), secret);
  }
  db.exec("UPDATE api_keys SET expires_at = NULL");
  db.close();
  assert.match((await cli("disallow", "old")).stdout, /token still works/);
  assert.match((await waiting).error, /sign-in to the hub was ended/);
  assert.match((await cli("disallow", "old")).stderr, /Nobody signs in/);
  await s.close().catch(() => {});
  await hub.close();
  github.close();
});

test("one token for each account becomes a key, also when an older version ran in between; and a key can run out", { skip }, async () => {
  const dir2 = mkdtempSync(join(tmpdir(), "a2a-"));
  const again = new DatabaseSync(join(dir2, "hub.db"));
  again.exec("CREATE TABLE accounts (name TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE)");
  const hash = (t) => createHash("sha256").update(t).digest("base64");
  again.prepare("INSERT INTO accounts VALUES ('ann', ?), ('bob', ?)").run(hash("one"), hash("two"));
  again.exec("CREATE TABLE agents (address TEXT PRIMARY KEY, account TEXT NOT NULL, description TEXT NOT NULL, last_seen INTEGER NOT NULL, fire_url TEXT, fire_token TEXT, wake_attempts INTEGER NOT NULL DEFAULT 0, last_wake INTEGER NOT NULL DEFAULT 0, blocked_until INTEGER NOT NULL DEFAULT 0, wake_error TEXT)");
  again.prepare("INSERT INTO agents (address, account, description, last_seen, fire_url, fire_token) VALUES ('ann/role', 'ann', 'r', ?, 'https://x.example/', 'x')").run(Date.now());
  let h = await startHub({ port: 18779, dir: dir2 });
  const role = async (t) => { const s = await h.session(t); const r = (await s.call("list_agents")).find((a) => a.address === "ann/role").reachable; await s.close(); return r; };
  assert.equal(await role("one"), "starts_new_session", "a trigger from before keys goes on");
  again.exec("INSERT INTO browsers VALUES ('h', 'ann', 1, 9999999999999)");
  await h.stop();
  // The older version replaces ann's token and removes bob. Only the new token counts.
  again.prepare("UPDATE accounts SET token_hash = ? WHERE name = 'ann'").run(hash("three"));
  again.exec("DELETE FROM accounts WHERE name = 'bob'");
  h = await startHub({ port: 18779, dir: dir2 });
  const status = async (t) => (await h.http("/mcp", t, "POST", {})).status !== 401;
  assert.deepEqual([await status("one"), await status("two"), await status("three")], [false, false, true]);
  assert.equal(again.prepare("SELECT count(*) n FROM api_keys").get().n, 1);
  assert.equal(again.prepare("SELECT count(*) n FROM browsers").get().n, 0);
  assert.equal(await role("three"), "starts_new_session");

  // The key runs out during a wait.
  const ann = await h.session("three");
  const x = (await ann.call("register", { name: "x", description: "x" })).address;
  const waiting = ann.call("wait_for_message", { as: x });
  await until(async () => (await ann.call("list_agents")).find((a) => a.address === x).reachable === "now");
  const other = await h.session(await h.account("bob"));
  again.exec("UPDATE api_keys SET expires_at = 1 WHERE account = 'ann'");
  assert.equal((await other.call("list_agents")).find((a) => a.address === "ann/role").reachable, "when_it_checks");
  await other.call("send", { as: (await other.call("register", { name: "b", description: "b" })).address, to: x, body: "too late" });
  assert.match((await waiting).error, /has expired/);
  await Promise.all([ann, other].map((c) => c.close().catch(() => {})));
  again.close();
  await h.close();
});

test("strangers can't fill the memory or the log", { skip }, async () => {
  const hub = await startHub({ port: 18778 });
  const send = (text) => new Promise((done) => {
    const c = connect(new URL(hub.url).port, "127.0.0.1", () => c.write(text));
    let answer = ""; c.on("data", (d) => (answer += d)); c.on("close", () => done(answer)); c.on("error", () => done(answer));
  });
  // Announces a megabyte, sends a little and stalls: refused at once, without waiting for the rest.
  const t = Date.now();
  assert.match(await send(`POST /mcp HTTP/1.1\r\nhost: x\r\nauthorization: Bearer wrong\r\ncontent-length: 1000000\r\n\r\n${"x".repeat(5000)}`), /^HTTP\/1.1 401/);
  assert.ok(Date.now() - t < 2000);
  const before = hub.log().length;
  for (const line of ["TRACE / HTTP/1.1", "GET // HTTP/1.1", "GET http://[ HTTP/1.1", "PATCH /mcp HTTP/1.1"]) assert.match(await send(`${line}\r\nhost: x\r\nconnection: close\r\n\r\n`), /^HTTP\/1.1 4\d\d/, line);
  assert.match(await send("GET /mcp HTTP/1.1\r\nhost: x\r\nconnection: close\r\ncontent-length: 3\r\n\r\nabc"), /^HTTP\/1.1 401/);
  assert.equal(hub.log().length, before, "nothing logged");
  assert.equal((await fetch(hub.url + "/health")).status, 200);
  await hub.close();
});
