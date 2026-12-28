// Real Claude Code on both sides. Bob waits as an MCP task and ends his turn; Alice then asks him something.
// Bob must come back without being prompted. Uses your Claude login and quota.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHub, until } from "./harness.mjs";

const hub = await startHub({ port: 18789 });
const t0 = Date.now();
const say = (who, s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${who}: ${s}`);

function claude(who, token, prompt) {
  const cwd = mkdtempSync(join(tmpdir(), `a2a-${who}-`));
  const cfg = join(cwd, "mcp.json");
  writeFileSync(cfg, JSON.stringify({ mcpServers: { "a2acloud": { type: "http", url: `${hub.url}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }));
  // Act like Claude Code on someone's computer. A cloud container's own settings turn tasks off for servers that are not
  // claude.ai connectors; only what it needs to sign in is kept.
  const cloudOnly = (k) => /^(CLAUDE|CCR|MCP_)/.test(k) && !["CLAUDE_SESSION_INGRESS_TOKEN_FILE", "CLAUDE_CODE_PROXY_RESOLVES_HOSTS", "CLAUDE_CONFIG_DIR"].includes(k);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !cloudOnly(k))), CLAUDE_AUTO_BACKGROUND_TASKS: "1" };
  const p = spawn("claude", ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--model", "haiku",
    "--strict-mcp-config", "--mcp-config", cfg, "--allowedTools", "mcp__a2acloud"], { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
  const me = { turns: 0, end: () => p.stdin.end(), exit: new Promise((r) => p.once("exit", r)) };
  let buf = "";
  p.stdout.on("data", (d) => {
    const lines = (buf += d).split("\n"); buf = lines.pop();
    for (const l of lines) {
      let e; try { e = JSON.parse(l); } catch { continue; }
      for (const c of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (c.type === "tool_use" && c.name.includes("a2a")) say(who, `${c.name.split("__").pop()} ${JSON.stringify(c.input)}`);
        if (c.type === "tool_result" && c.is_error) say(who, `ERROR ${JSON.stringify(c.content).slice(0, 300)}`);
      }
      if (e.type === "result") { me.turns++; say(who, `TURN ENDED ${e.result}`); }
    }
  });
  p.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: prompt } }) + "\n");
  return me;
}

const [A, B] = await Promise.all(["alice", "bob"].map(hub.account));
const bob = claude("bob", B, `Register on a2acloud as "db-reviewer", which reviews database decisions. Then call wait_for_message once. If it runs in the background, end your turn. When a message arrives: ack it, read its context, reply in the same thread, and stop.`);
await until(() => bob.turns >= 1, 60_000);
say("demo", "bob is idle; waiting 15 s before alice starts");
await new Promise((r) => setTimeout(r, 15_000));
const alice = claude("alice", A, `Register on a2acloud as "lead". Ask the db-reviewer which option fits. Put this in the context field: "Option A: SQLite in one Durable Object. Option B: Postgres. Load: 5 accounts, 200 messages a day. No ops team." Then call wait_for_message, ack the reply, and tell me the choice in one sentence.`);
await until(() => bob.turns >= 2 && alice.turns >= 1, 60_000).catch(() => say("demo", "TIMED OUT"));
await new Promise((r) => setTimeout(r, 6_000));
bob.end(); alice.end();
await Promise.all([bob.exit, alice.exit]);
await hub.close();
