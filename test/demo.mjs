// "Done" from docs/design/simpler.md: two real Claude Code sessions talk to each other, and their person says only these two
// sentences. Uses your Claude login and quota. RUNS=10 repeats it, five at a time.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHub, until } from "./harness.mjs";

const FIRST = "Join a2acloud as reviewer and keep listening.";
const SECOND = "Ask reviewer on a2acloud to check my plan: keep all messages in one SQLite file. We have 5 users, 200 messages a day and nobody for operations.";
const RUNS = Number(process.env.RUNS ?? 1);
const SECONDS = 90;

function claude(say, who, hub, token, prompt) {
  const cwd = mkdtempSync(join(tmpdir(), `a2a-${who}-`));
  const cfg = join(cwd, "mcp.json");
  writeFileSync(cfg, JSON.stringify({ mcpServers: { a2acloud: { type: "http", url: `${hub.url}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }));
  // Act like Claude Code on someone's computer. A cloud container's own settings turn tasks off for servers that are not
  // claude.ai connectors; only what it needs to sign in is kept.
  const cloudOnly = (k) => /^(CLAUDE|CCR|MCP_)/.test(k) && !["CLAUDE_SESSION_INGRESS_TOKEN_FILE", "CLAUDE_CODE_PROXY_RESOLVES_HOSTS", "CLAUDE_CONFIG_DIR"].includes(k);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !cloudOnly(k))), CLAUDE_AUTO_BACKGROUND_TASKS: "1" };
  const p = spawn("claude", ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--model", "haiku",
    "--strict-mcp-config", "--mcp-config", cfg, "--allowedTools", "mcp__a2acloud"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const me = { turns: [], calls: [], got: "", end: () => p.stdin.end(), stop: () => p.kill(), exit: new Promise((r) => p.once("exit", r)) };
  let buf = "";
  p.stdout.on("data", (d) => {
    const lines = (buf += d).split("\n"); buf = lines.pop();
    for (const l of lines) {
      let e; try { e = JSON.parse(l); } catch { continue; }
      for (const c of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (c.type === "tool_use" && c.name.includes("a2a")) { me.calls.push(c.name.split("__").pop()); if (me.calls.at(-1) === "send") me.sent = Date.now(); say(who, `${me.calls.at(-1)} ${JSON.stringify(c.input)}`); }
        if (c.type === "tool_result" && c.is_error) say(who, `ERROR ${JSON.stringify(c.content).slice(0, 300)}`);
      }
      if (e.type === "result") { me.turns.push({ at: Date.now(), text: String(e.result) }); say(who, `TURN ENDED ${e.result}`); }
    }
  });
  p.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: prompt } }) + "\n");
  return me;
}

async function run(n) {
  const hub = await startHub({ port: 18820 + n });
  const t0 = Date.now();
  const log = [];
  const say = (who, s) => { const line = `[${n} ${((Date.now() - t0) / 1000).toFixed(1)}s] ${who}: ${s}`; if (RUNS === 1) console.log(line); else log.push(line); };
  const token = await hub.account("me");
  const see = await hub.session(token);
  const state = async (name) => (await see.call("who")).sessions.find((s) => s.name === name)?.state;
  const sessions = [];
  let why = "the reviewer did not join as reviewer and listen";
  try {
    const one = claude(say, "first", hub, token, FIRST);
    sessions.push(one);
    await until(async () => one.turns.length && await state("reviewer") === "listening", SECONDS * 1000);
    say("person", "(leaves the first session, opens another)");
    const before = one.turns.length;
    const two = claude(say, "second", hub, token, SECOND);
    sessions.push(two);
    why = "the reviewer was not brought back, or did not answer";
    await until(() => one.turns.length > before && one.calls.includes("send"), SECONDS * 1000);
    why = "the answer did not reach the person";
    // Whatever the second session says after the reviewer has sent something. It has its turn when the answer brings it back.
    const answered = one.sent;
    await until(() => two.turns.some((t) => t.at > answered && /SQLite/i.test(t.text)), SECONDS * 1000);
    why = "the reviewer did not go on listening";
    await until(async () => await state("reviewer") === "listening", 20_000);
    why = null;
  } catch (e) { if (!/not met in time/.test(e.message)) why = e.message; }
  for (const s of sessions) s.end();
  await Promise.all(sessions.map((s) => Promise.race([s.exit, new Promise((r) => setTimeout(r, 8_000)).then(s.stop)])));
  await see.close(); await hub.close();
  console.log(`${why ? "FAILED" : "worked"} run ${n}, ${((Date.now() - t0) / 1000).toFixed(0)} s${why ? `: ${why}` : ""}`);
  if (why || process.env.LOG) console.log(log.join("\n"));
  return !why;
}
const results = [];
for (let i = 0; i < RUNS; i += 5) results.push(...await Promise.all(Array.from({ length: Math.min(5, RUNS - i) }, (_, k) => run(i + k))));
console.log(`${results.filter(Boolean).length} of ${RUNS} worked`);
