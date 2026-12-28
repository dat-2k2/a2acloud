import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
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

/** Every test runs against either version: RUNTIME=node (default) or RUNTIME=cloudflare. */
const onNode = (process.env.RUNTIME ?? "node") === "node";
const ADMIN = randomBytes(32).toString("hex");

export async function startHub({ port, vars = {} }) {
  if (onNode) port += 100; // both versions can be tested at the same time
  const dir = mkdtempSync(join(tmpdir(), "a2a-"));
  const all = { ADMIN_TOKEN: ADMIN, WAKE_KEY: randomBytes(32).toString("base64"), ...vars };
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
  const hub = {
    url: `http://127.0.0.1:${port}`, dir,
    restart: async () => { await stop(); await start(); },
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
