import { createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sha256 } from "./crypto.ts";
import type { Config, HubCore } from "./hub.ts";
import { buildServer, text } from "./mcp.ts";

const Name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const Wake = z.object({ role: Name, description: text(300).optional(), url: z.url().nullable(), token: z.string().min(1).nullable() })
  .refine((w) => (w.url === null) === (w.token === null), "url and token go together");
const Account = z.object({ name: Name, days: z.number().int().min(1).max(3650).nullable().default(null) });

const MAX_BODY = 1024 * 1024;
async function readJson(req: Request): Promise<unknown> {
  let size = 0;
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of req.body ?? []) {
    if ((size += chunk.length) > 16 * 1024) return null; // these requests are small
    text += decoder.decode(chunk, { stream: true });
  }
  try { return JSON.parse(text); } catch { return null; }
}

const json = (data: unknown, status = 200) => Response.json(data, { status });

/** The admin token can create accounts, so a guessable one opens the hub to anybody. */
export const weakAdminToken = (token: string | undefined) => !token || token.length < 32 || new Set(token).size < 10;

/** Answers every request, wherever the hub runs. */
export async function handle(req: Request, hub: HubCore, config: Config): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/health") return json({ ok: true });
  const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return json({ error: "missing bearer token" }, 401);

  if (url.pathname === "/admin/accounts") {
    // Comparing hashes keeps the comparison time independent of the secret.
    if (weakAdminToken(config.ADMIN_TOKEN) || (await sha256(token)) !== (await sha256(config.ADMIN_TOKEN!))) return json({ error: "forbidden" }, 403);
    if (req.method === "GET") return json(hub.listAccounts());
    const p = Account.safeParse(await readJson(req));
    if (!p.success) return json({ error: "name must be lowercase letters, digits and hyphens; days a whole number up to 3650" }, 400);
    if (req.method === "POST") return json({ name: p.data.name, ...(await hub.issueToken(p.data.name, p.data.days)) });
    if (req.method === "DELETE") return json({ removed: hub.removeAccount(p.data.name) });
    return json({ error: "method not allowed" }, 405);
  }

  const account = await hub.authenticate(token);
  if (!account) return json({ error: "unknown or expired token" }, 401);

  if (url.pathname === "/mcp") {
    // Stateless: the hub holds all state, so there is no MCP session to lose. The handler answers clients on the
    // 2026-07-28 protocol and on the older handshake. "sse" sends headers at once, before a long wait ends.
    return createMcpHandler(() => buildServer(hub, account), { responseMode: "sse", maxRequestBodySize: MAX_BODY }).fetch(req);
  }
  // Not an MCP tool, so the routine token never enters a model's transcript.
  if (url.pathname === "/wake" && req.method === "PUT") {
    const p = Wake.safeParse(await readJson(req));
    if (!p.success) return json({ error: p.error.issues[0].message }, 400);
    const r = await hub.setWake(account, p.data);
    return json(r, r.ok ? 200 : 400);
  }
  return json({ error: "not found" }, 404);
}
