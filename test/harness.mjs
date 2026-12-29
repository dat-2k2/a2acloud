import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await fn(); if (v) return v; }
  throw new Error("condition not met in time");
}

/** Stands in for api.anthropic.com. Records fires; onFire can play the woken session. */
export async function fakeFire() {
  const state = { fires: [], status: 200, retryAfter: null, onFire: null };
  const server = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    state.fires.push({ url: req.url, auth: req.headers.authorization, version: req.headers["anthropic-version"], body: JSON.parse(body), at: Date.now() });
    res.writeHead(state.status, { "content-type": "application/json", ...(state.retryAfter ? { "retry-after": String(state.retryAfter) } : {}) });
    res.end(JSON.stringify({ type: "routine_fire", claude_code_session_id: "session_fake" }));
    if (state.status === 200) state.onFire?.();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  state.prefix = `http://127.0.0.1:${server.address().port}/`;
  state.close = () => server.close();
  return state;
}

/** Stands in for github.com, api.github.com and the places where clients publish their documents. As strict as GitHub is. */
export async function fakeGithub() {
  const state = { user: { id: 1, login: "octocat" }, users: {}, codes: new Map(), asked: [], fetched: [], documents: {}, deny: false, onToken: null };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, state.url);
    let body = ""; for await (const c of req) body += c;
    const send = (status, data) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (url.pathname === "/login/oauth/authorize") {
      const q = Object.fromEntries(url.searchParams);
      state.asked.push(q);
      const to = new URL(q.redirect_uri);
      to.searchParams.set("state", q.state);
      if (state.deny) to.searchParams.set("error", "access_denied");
      else {
        const code = randomBytes(10).toString("hex");
        state.codes.set(code, { ...q, user: state.user });
        to.searchParams.set("code", code);
      }
      return res.writeHead(302, { location: to.href }).end();
    }
    if (url.pathname === "/login/oauth/access_token") {
      const q = Object.fromEntries(new URLSearchParams(body));
      const c = state.codes.get(q.code);
      state.codes.delete(q.code);
      const good = c && q.client_id === "gh-id" && q.client_secret === "gh-secret" && q.redirect_uri === c.redirect_uri && sha(q.code_verifier) === c.code_challenge;
      await state.onToken?.();
      return send(200, good ? { access_token: `gho_${c.user.id}_${c.user.login}`, token_type: "bearer", scope: "" } : { error: "bad_verification_code" });
    }
    if (url.pathname === "/user") {
      const [, id, login] = req.headers.authorization?.match(/^Bearer gho_(\d+)_(.+)$/) ?? [];
      return id && req.headers["user-agent"] ? send(200, { id: Number(id), login }) : send(401, {});
    }
    if (url.pathname.startsWith("/users/")) {
      const u = state.users[url.pathname.slice(7)];
      return u ? send(200, u) : send(404, {});
    }
    state.fetched.push(url.pathname);
    const d = state.documents[url.pathname];
    return typeof d === "function" ? d(res) : d ? send(200, d) : send(404, {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => { server.closeAllConnections(); server.close(); };
  /** Publishes a client's document and returns the client's ID. */
  state.client = (path, redirect_uris, more = {}) => {
    state.documents[path] = { client_id: state.url + path, client_name: path, redirect_uris, token_endpoint_auth_method: "none", ...more };
    return state.url + path;
  };
  return state;
}
export const sha = (text) => createHash("sha256").update(text ?? "").digest("base64url");

/** A browser: keeps cookies, follows nothing by itself. */
export function browser(hub) {
  const jar = new Map();
  const go = async (path, init = {}) => {
    const res = await fetch(new URL(path, hub.url), { ...init, redirect: "manual", headers: { ...init.headers, cookie: [...jar].map((c) => c.join("=")).join("; ") } });
    for (const c of res.headers.getSetCookie()) {
      const [, name, value] = c.match(/^([^=]+)=([^;]*)/);
      if (/Max-Age=0/.test(c)) jar.delete(name); else jar.set(name, value);
    }
    return { status: res.status, to: res.headers.get("location"), html: await res.text(), headers: res.headers };
  };
  /** The hidden fields of a page's first form. */
  const fields = (html) => Object.fromEntries([...(html.match(/<form.*?<\/form>/s)?.[0] ?? "").matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)]
    .map(([, k, v]) => [k, v.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))]));
  return { jar, go, fields, post: (path, p) => go(path, { method: "POST", body: new URLSearchParams(p) }) };
}

/** Every test runs against either version: RUNTIME=node (default) or RUNTIME=cloudflare. */
const onNode = (process.env.RUNTIME ?? "node") === "node";
const ADMIN = randomBytes(32).toString("hex");

export async function startHub({ port, vars = {}, github, dir = mkdtempSync(join(tmpdir(), "a2a-")) }) {
  if (onNode) port += 100; // both versions can be tested at the same time
  const login = github && { PUBLIC_URL: `http://127.0.0.1:${port}`, GITHUB_CLIENT_ID: "gh-id", GITHUB_CLIENT_SECRET: "gh-secret", GITHUB_URL: github.url, GITHUB_API_URL: github.url, LOGIN_TRIES: 10_000 };
  const all = { ADMIN_TOKEN: ADMIN, WAKE_KEY: randomBytes(32).toString("base64"), ...login, ...vars };
  let proc;
  const start = async () => {
    if (await fetch(hub.url).then(() => true, () => false)) throw new Error(`port ${port} is in use, probably by an earlier test run`);
    const options = { detached: true, stdio: ["ignore", "pipe", "pipe"] };
    proc = onNode
      ? spawn("node", ["src/server.ts"], { ...options, env: { ...process.env, ...all, PORT: port, DATA_DIR: dir } })
      : spawn("node_modules/.bin/wrangler", ["dev", "--port", port, "--inspector-port", port + 1000, "--persist-to", dir,
        ...Object.entries(all).flatMap(([k, v]) => ["--var", `${k}:${v}`])], options);
    let log = ""; for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (log += d));
    hub.log = () => log;
    await until(() => fetch(hub.url).then(() => true, () => false), 60_000).catch(() => { throw new Error(log); });
  };
  const stop = async () => {
    const gone = new Promise((r) => proc.once("exit", r));
    process.kill(-proc.pid, "SIGTERM");
    await gone;
  };
  process.once("exit", () => { try { process.kill(-proc.pid, "SIGTERM"); } catch { /* already gone */ } }); // also after a failed test
  const hub = {
    url: `http://127.0.0.1:${port}`, dir,
    stop: () => stop(),
    restart: async (vars = {}) => { await stop(); Object.assign(all, vars); await start(); },
    close: async () => { await stop(); rmSync(dir, { recursive: true, force: true }); },
    admin: ADMIN,
    http: (path, token, method = "GET", body) => fetch(hub.url + path, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) }),
    account: async (name) => (await (await hub.http("/admin/accounts", ADMIN, "POST", { name })).json()).token,
    /** A client on the 2026-07-28 protocol that supports tasks, like current Claude Code. */
    modern: async (token) => {
      const tasks = new TasksClientExtension();
      const c = new ModernClient({ name: "modern-test", version: "0" }, { extensions: [tasks], versionNegotiation: { mode: "auto" } });
      await c.connect(new ModernTransport(new URL(hub.url + "/mcp"), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      const parse = (r) => (r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text));
      const call = async (name, args = {}) => {
        const o = await tasks.callTool({ name, arguments: args });
        return o.kind === "task" ? { task: o.task } : parse(o.result);
      };
      return { call, tasks, parse, client: c, close: () => c.close() };
    },
    /** A client on the older handshake without tasks, like many other vendors' clients. */
    session: async (token) => {
      const c = new Client({ name: "test", version: "0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(hub.url + "/mcp"), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      const call = async (name, args = {}, opts) => {
        const r = await c.callTool({ name, arguments: args }, undefined, opts);
        const text = r.content[0].text;
        return r.isError ? { error: text } : JSON.parse(text);
      };
      return { call, client: c, close: () => c.close() };
    },
  };
  await start();
  return hub;
}
