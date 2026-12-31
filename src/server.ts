// The hub on an ordinary server: Node and one SQLite file. Start it with `node src/server.ts`.
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebStream } from "node:stream/web";
import { handle } from "./http.ts";
import { loginProblem } from "./login.ts";
import { weakAdminToken } from "./admin.ts";
import { type Config, type Host, HubCore, type SqlValue } from "./hub.ts";

const env = process.env as Config & { PORT?: string; HOST?: string; DATA_DIR?: string };
const DAY = 24 * 3_600_000;

if (weakAdminToken(env.ADMIN_TOKEN)) {
  console.error("ADMIN_TOKEN is missing or easy to guess. Set it to the output of: openssl rand -hex 32");
  process.exit(1);
}
if (env.WAKE_KEY && Buffer.from(env.WAKE_KEY, "base64").length !== 32) {
  console.error("WAKE_KEY must be 32 bytes in base64. Set it to the output of: openssl rand -base64 32");
  process.exit(1);
}
if (loginProblem(env)) {
  console.error(loginProblem(env));
  process.exit(1);
}

const dir = env.DATA_DIR ?? "data";
mkdirSync(dir, { recursive: true });
const db = new DatabaseSync(join(dir, "hub.db"));
// FULL: a message the hub has accepted survives a power cut. secure_delete: what is deleted is overwritten in the file.
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 5000;");

const statements = new Map<string, ReturnType<typeof db.prepare>>();
const sql: Host["sql"] = {
  exec<T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]) {
    if (!params.length && query.trim().includes(";")) { // the schema: several statements at once
      db.exec(query);
      return { toArray: () => [], one: () => { throw new Error("no rows"); } };
    }
    let s = statements.get(query);
    if (!s) statements.set(query, (s = db.prepare(query)));
    const rows = s.all(...(params as string[])) as T[];
    return {
      toArray: () => rows,
      one: () => { if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`); return rows[0]; },
    };
  },
};
const transaction: Host["transaction"] = (run) => {
  db.exec("BEGIN");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK"); // a full disk has already ended it
    throw e;
  }
};

let timer: NodeJS.Timeout | undefined;
const tick = () => hub.tick().catch((e) => { console.error("tick failed:", e); schedule(Date.now() + 60_000); });
function schedule(at: number | null) {
  clearTimeout(timer);
  // Node's timers can't wait longer than 24.8 days. Waking up early is harmless: tick() sets the next time.
  if (at !== null) timer = setTimeout(tick, Math.min(Math.max(at - Date.now(), 0), DAY));
}
const hub = new HubCore({ sql, transaction, schedule, offline: true }, env);
await hub.tick(); // catch up with what fell due while the server was off

const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const left = (e: unknown) => ["ERR_STREAM_PREMATURE_CLOSE", "ECONNRESET", "ABORT_ERR"].includes((e as NodeJS.ErrnoException).code ?? "");

const server = createServer(async (req, res) => {
  const refuse = (status: number, error: string) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { "content-type": "application/json", connection: "close" }).end(JSON.stringify({ error }));
  };
  // Not logged: anyone can send these, as fast as they like.
  if (!METHODS.has(req.method ?? "") || !req.url?.startsWith("/") || !URL.canParse(`http://hub${req.url}`)) return refuse(400, "bad request");
  req.on("error", () => {}); // the client left while sending
  try {
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (v === undefined ? [] : Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])) as [string, string][]);
    // The body stays unread until handle() has checked the token, so strangers can't fill the memory.
    const body = req.method === "GET" ? undefined : (Readable.toWeb(req) as unknown as ReadableStream);
    // Behind a proxy, the last address in this header is the one the proxy saw.
    const from = req.headers["x-forwarded-for"]?.toString().split(",").at(-1)!.trim() ?? req.socket.remoteAddress ?? "";
    // The address the browser used, as far as it is known. Only the owner's page depends on it.
    const base = URL.parse(`${req.headers["x-forwarded-proto"] === "https" ? "https" : "http"}://${req.headers.host}`);
    const address = base && base.href === `${base.origin}/` ? base.origin : "http://hub";
    const response = await handle(new Request(address + req.url, { method: req.method, headers, body, signal: gone.signal, duplex: "half" } as RequestInit), hub, env, from);
    // An unread rest of the body ends with the connection.
    const cookies = response.headers.getSetCookie();
    res.writeHead(response.status, { ...Object.fromEntries(response.headers), ...(cookies.length ? { "set-cookie": cookies } : {}), ...(response.status >= 400 ? { connection: "close" } : {}) });
    res.flushHeaders();
    if (response.body) await pipeline(Readable.fromWeb(response.body as unknown as WebStream), res);
    else res.end();
  } catch (e) {
    if (left(e) || res.destroyed) return;
    console.error("request failed:", e);
    refuse(500, "internal error");
  }
});
server.headersTimeout = 10_000;
server.requestTimeout = 30_000; // for sending the request; a waiting answer may take longer
server.maxConnections = 1000;
const port = Number(env.PORT ?? 8787);
server.listen(port, env.HOST ?? "127.0.0.1", () => console.log(`a2acloud listens on ${env.HOST ?? "127.0.0.1"}:${port}, data in ${dir}`));

for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    server.close();
    server.closeAllConnections(); // open waits end; sessions ask again
    clearTimeout(timer);
    db.close();
    process.exit(0);
  });
