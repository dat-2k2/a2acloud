// The hub on an ordinary server: Node and one SQLite file. Start it with `node src/server.ts`.
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebStream } from "node:stream/web";
import { handle, weakAdminToken } from "./http.ts";
import { type Config, type Host, HubCore, type SqlValue } from "./hub.ts";

const env = process.env as Config & { PORT?: string; HOST?: string; DATA_DIR?: string };
const MAX_BODY = 1024 * 1024;
const DAY = 24 * 3_600_000;

if (weakAdminToken(env.ADMIN_TOKEN)) {
  console.error("ADMIN_TOKEN is missing or easy to guess. Set it to the output of: openssl rand -hex 32");
  process.exit(1);
}
if (env.WAKE_KEY && Buffer.from(env.WAKE_KEY, "base64").length !== 32) {
  console.error("WAKE_KEY must be 32 bytes in base64. Set it to the output of: openssl rand -base64 32");
  process.exit(1);
}

const dir = env.DATA_DIR ?? "data";
mkdirSync(dir, { recursive: true });
const db = new DatabaseSync(join(dir, "hub.db"));
// FULL: a message the hub has accepted survives a power cut.
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");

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
    db.exec("ROLLBACK");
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
const hub = new HubCore({ sql, transaction, schedule }, env);
await hub.tick(); // catch up with what fell due while the server was off

const server = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      if ((size += c.length) > MAX_BODY) {
        res.writeHead(413, { "content-type": "application/json", connection: "close" }).end('{"error":"request too large"}');
        return;
      }
      chunks.push(c);
    }
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (v === undefined ? [] : Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])) as [string, string][]);
    const response = await handle(new Request(new URL(req.url ?? "/", "http://hub"), {
      method: req.method, headers, body: size ? Buffer.concat(chunks) : undefined, signal: gone.signal,
    }), hub, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.flushHeaders();
    if (response.body) await pipeline(Readable.fromWeb(response.body as unknown as WebStream), res);
    else res.end();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_STREAM_PREMATURE_CLOSE") return; // the client left during a wait
    console.error("request failed:", e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end('{"error":"internal error"}');
    else res.destroy();
  }
});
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
