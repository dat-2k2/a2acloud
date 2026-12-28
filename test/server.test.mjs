// What only the server version has: startup checks, the file on disk, request limits and the command line.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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
