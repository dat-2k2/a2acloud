import { createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkAdminToken } from "./admin.ts";
import type { Config, HubCore } from "./hub.ts";
import { handleAccount } from "./account.ts";
import { challenge, handleLogin, loginSettings } from "./login.ts";
import { buildServer, text } from "./mcp.ts";
import { handleOwner } from "./owner.ts";
import { limited, page } from "./pages.ts";

const Name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const Wake = z.object({ role: Name, description: text(300).optional(), url: z.url().nullable(), token: z.string().min(1).nullable() })
  .refine((w) => (w.url === null) === (w.token === null), "url and token go together");
const Account = z.object({ name: Name, days: z.number().int().min(1).max(3650).nullable().default(null) });
const Person = z.object({ name: Name, id: z.number().int().positive(), login: z.string().min(1).max(100) });

const MAX_BODY = 1024 * 1024;
async function readJson(req: Request): Promise<unknown> {
  const text = await limited(req.body, 16 * 1024); // these requests are small
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

const json = (data: unknown, status = 200) => Response.json(data, { status });

/** Answers every request, wherever the hub runs. "from" is the network address it came from. */
export async function handle(req: Request, hub: HubCore, config: Config, from: string): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/health") {
    hub.check();
    return json({ ok: true });
  }
  const login = loginSettings(config);
  const owner = await handleOwner(req, url, hub, config, login, from);
  if (owner) return owner;
  if (login) {
    const answer = await handleLogin(req, url, hub, login, from) ?? await handleAccount(req, url, hub, login);
    if (answer) return answer;
  }
  // Somebody who mistyped the address in a browser.
  if (req.method === "GET" && url.pathname !== "/mcp" && !req.headers.has("authorization") && req.headers.get("accept")?.includes("text/html"))
    return page(404, "There is nothing here", `<p><a href="/">Go to the hub's first page</a></p>`);
  const refuse = (error: string, invalid = true) =>
    Response.json({ error }, { status: 401, headers: login && url.pathname === "/mcp" ? { "www-authenticate": challenge(login, invalid) } : {} });
  const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return refuse("missing bearer token", false);

  if (url.pathname.startsWith("/admin/")) {
    const answer = await checkAdminToken(token, config, from);
    if (answer !== "right") return answer === "wait" ? json({ error: "too many wrong attempts, try again in 10 minutes" }, 429) : json({ error: "forbidden" }, 403);
  }
  if (url.pathname === "/admin/accounts") {
    if (req.method === "GET") return json(hub.listAccounts());
    const p = Account.safeParse(await readJson(req));
    if (!p.success) return json({ error: "name must be lowercase letters, digits and hyphens; days a whole number up to 3650" }, 400);
    if (req.method === "POST") return json({ name: p.data.name, ...(await hub.issueToken(p.data.name, p.data.days)) });
    if (req.method === "DELETE") return json({ removed: hub.removeAccount(p.data.name) });
    return json({ error: "method not allowed" }, 405);
  }

  if (url.pathname === "/admin/github") {
    const body = await readJson(req);
    if (req.method === "PUT") {
      const p = Person.safeParse(body);
      if (!p.success) return json({ error: "name must be lowercase letters, digits and hyphens; id GitHub's number for the user" }, 400);
      if (!login) return json({ error: "Signing in with GitHub is not set up on this hub. See the README." }, 400);
      const r = hub.allowGithub(p.data.name, p.data.id, p.data.login);
      return json(r, r.ok ? 200 : 400);
    }
    const p = Account.safeParse(body);
    if (req.method !== "DELETE" || !p.success) return json({ error: "bad request" }, 400);
    return json({ removed: hub.disallowGithub(p.data.name), has_token: hub.listKeys(p.data.name).some((k) => k.expires_at === null || k.expires_at > Date.now()) });
  }

  // A sign-in is for the tools only. Triggers outlive it, so setting them takes the account's fixed token.
  const access = await hub.authenticate(token) ?? (login && url.pathname === "/mcp" ? await hub.authenticateSignIn(token, login.clients) : null);
  if (!access) return refuse("unknown or expired token");

  if (url.pathname === "/mcp") {
    // Stateless: the hub holds all state, so there is no MCP session to lose. The handler answers clients on the
    // 2026-07-28 protocol and on the older handshake. "sse" sends headers at once, before a long wait ends.
    let ended = false;
    if (req.headers.get("mcp-method") === "subscriptions/listen") {
      const stop = new AbortController();
      const forget = hub.watch(access, () => stop.abort());
      req.signal.addEventListener("abort", forget, { once: true });
      req = new Request(req, { signal: AbortSignal.any([req.signal, stop.signal]) });
    }
    const response = await createMcpHandler(() => {
      // Sending the body can take a while. Access may have ended since.
      if ((ended = hub.ended(access) !== null)) throw new Error("access ended");
      return buildServer(hub, access);
    }, { responseMode: "sse", maxRequestBodySize: MAX_BODY }).fetch(req);
    return ended ? refuse("unknown or expired token") : response;
  }
  // Not an MCP tool, so the routine token never enters a model's transcript.
  if (url.pathname === "/wake" && req.method === "PUT") {
    const p = Wake.safeParse(await readJson(req));
    if (!p.success) return json({ error: p.error.issues[0].message }, 400);
    const r = await hub.setWake(access, p.data);
    return json(r, r.ok ? 200 : 400);
  }
  return json({ error: "not found" }, 404);
}
