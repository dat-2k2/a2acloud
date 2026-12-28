// What only the server version has: startup checks, the file on disk, request limits and the command line.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { connect } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { startHub } from "./harness.mjs";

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
