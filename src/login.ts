// Signing in with GitHub: the pages and endpoints of OAuth 2.1 as MCP asks for it. The reasons are in docs/login.md.
import { getOAuthProtectedResourceMetadataUrl, oauthMetadataResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { open, randomHex, seal, sha256 } from "./crypto.ts";
import type { Config, HubCore } from "./hub.ts";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata,https://claude.ai/oauth/claude-code-client-metadata";
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?=\/)/;
const BROWSER_S = 8 * 3600; // the hub ends the session at the same time
const COOKIE_MS = 10 * 60_000; // as long as GitHub's code lasts
const MAX_COOKIE = 3900; // browsers drop cookies over 4096 bytes

export type Settings = { origin: string; resource: string; id: string; secret: string; clients: string[]; tries: number; clientTtl: number; github: string; api: string };

const localhost = (u: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
const secure = (s: string) => URL.canParse(s) && (new URL(s).protocol === "https:" || (new URL(s).protocol === "http:" && localhost(new URL(s))));

/** What is wrong with the settings for signing in, or null. */
export function loginProblem(c: Config): string | null {
  if (!c.GITHUB_CLIENT_ID && !c.GITHUB_CLIENT_SECRET) return null;
  if (!c.GITHUB_CLIENT_ID || !c.GITHUB_CLIENT_SECRET) return "GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET go together.";
  if (!c.PUBLIC_URL || !secure(c.PUBLIC_URL) || new URL(c.PUBLIC_URL).href !== new URL(c.PUBLIC_URL).origin + "/")
    return "Signing in with GitHub needs PUBLIC_URL, such as https://hub.example.com, without a path.";
  if ((c.LOGIN_CLIENTS || CLAUDE).split(",").some((u) => !secure(u.trim()))) return "LOGIN_CLIENTS must be https addresses, separated by commas.";
  return null;
}

/** Null when signing in is not set up; the hub then works with fixed tokens only. */
export function loginSettings(c: Config): Settings | null {
  if (!c.GITHUB_CLIENT_ID || loginProblem(c)) return null;
  const { origin } = new URL(c.PUBLIC_URL!);
  return {
    origin, resource: `${origin}/mcp`, id: c.GITHUB_CLIENT_ID, secret: c.GITHUB_CLIENT_SECRET!,
    clients: (c.LOGIN_CLIENTS || CLAUDE).split(",").map((u) => u.trim()),
    tries: Number(c.LOGIN_TRIES ?? 20), clientTtl: Number(c.CLIENT_TTL_MS ?? 3_600_000), github: c.GITHUB_URL ?? "https://github.com", api: c.GITHUB_API_URL ?? "https://api.github.com",
  };
}

/** Tells a client where to sign in. */
export const challenge = (s: Settings, invalid: boolean) =>
  `Bearer ${invalid ? 'error="invalid_token", ' : ""}resource_metadata="${getOAuthProtectedResourceMetadataUrl(new URL(s.resource))}"`;

/** Answers the requests that belong to signing in. All of them come from strangers. */
export async function handleLogin(req: Request, url: URL, hub: HubCore, s: Settings, from: string): Promise<Response | undefined> {
  const metadata = oauthMetadataResponse(req, {
    resourceServerUrl: new URL(s.resource), resourceName: "a2acloud",
    oauthMetadata: {
      issuer: s.origin, authorization_endpoint: `${s.origin}/oauth/authorize`, token_endpoint: `${s.origin}/oauth/token`,
      revocation_endpoint: `${s.origin}/oauth/revoke`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], revocation_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    },
  });
  if (metadata) return metadata;
  const route = `${req.method} ${url.pathname}`;
  if (route === "GET /oauth/authorize") return authorize(req, url.searchParams, s);
  if (route === "POST /oauth/authorize") return approve(req, s);
  if (route === "GET /oauth/callback") return callback(req, url.searchParams, hub, s, from);
  if (route === "POST /oauth/token") return token(req, hub, s);
  if (route === "POST /oauth/revoke") {
    const p = await form(req);
    if (p?.get("token")) await hub.revoke(p.get("token")!);
    return new Response(null, { status: 200, headers: NO_STORE });
  }
}

// ---- what the client asks for -----------------------------------------------

type Ask = { client_id: string; name: string; redirect_uri: string; challenge: string; state: string | null };

/** Something that is shown to the person instead of being sent to the client. */
export class Refusal extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

/** Checks a request to sign in. Runs again when the form comes back, because a form can contain anything. */
async function check(p: URLSearchParams, s: Settings): Promise<Ask | Response> {
  if (new Set(p.keys()).size !== [...p.keys()].length) throw new Refusal("The app sent an invalid request: a value appears twice.");
  const client_id = p.get("client_id") ?? "";
  const redirect_uri = p.get("redirect_uri") ?? "";
  if (!s.clients.includes(client_id)) throw new Refusal(`This hub doesn't accept the app "${client_id.slice(0, 200)}". Its owner can add it to LOGIN_CLIENTS.`);
  const client = await clientDocument(client_id, s.clientTtl);
  // Programs on a computer listen on any free port. Everything else has to match exactly.
  const portless = (u: string) => u.replace(LOOPBACK, "http://$1");
  if (!URL.canParse(redirect_uri) || !client.redirect_uris.some((u) => u === redirect_uri || (LOOPBACK.test(u) && LOOPBACK.test(redirect_uri) && portless(u) === portless(redirect_uri))))
    throw new Refusal("The app asked to send you to an address that isn't its own.");
  // The address is the client's own from here on, so it can be told what is wrong.
  const ask = { client_id, name: client.client_name, redirect_uri, challenge: p.get("code_challenge") ?? "", state: p.get("state") };
  const no = (error: string, error_description: string) => back(ask, s, { error, error_description });
  if (p.get("response_type") !== "code") return no("unsupported_response_type", "response_type must be code");
  if (p.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(ask.challenge)) return no("invalid_request", "PKCE with S256 is required");
  if (!forThisHub(p, s)) return no("invalid_target", `resource must be ${s.resource}`);
  return ask;
}

/** This hub has one resource, so older clients that don't name it mean this one. */
const forThisHub = (p: URLSearchParams, s: Settings) => {
  const r = p.get("resource");
  return r === null || (URL.canParse(r) && new URL(r).href === s.resource);
};

/** Back to the client, with a code or an error. */
function back(ask: Ask, s: Settings, params: Record<string, string>, cookies: string[] = []) {
  const to = new URL(ask.redirect_uri);
  for (const [k, v] of Object.entries({ ...params, ...(ask.state === null ? {} : { state: ask.state }), iss: s.origin })) to.searchParams.set(k, v);
  return redirect(to.href, cookies);
}

const Document = z.object({
  client_id: z.string(), client_name: z.string().min(1).max(100), redirect_uris: z.array(z.string()).min(1).max(50),
  token_endpoint_auth_method: z.string().default("none"),
});
type Client = z.infer<typeof Document>;
const documents = new Map<string, { until: number; last: Client | null; next: Promise<Client | null> }>();

/** The client's metadata document. Only the listed ones are ever fetched, so this map stays small. */
async function clientDocument(client_id: string, ttl: number): Promise<Client> {
  let d = documents.get(client_id);
  if (!d || d.until <= Date.now()) {
    const entry = d = { until: Date.now() + ttl, last: d?.last ?? null, next: fetchDocument(client_id).catch(() => null) };
    documents.set(client_id, entry);
    // After a failure the last good one stays in use. Asking again waits a moment: strangers can cause this.
    entry.next = entry.next.then((c) => { if (!c) entry.until = Date.now() + 10_000; return entry.last = c ?? entry.last; });
  }
  const client = await d.next;
  if (!client) throw new Refusal(`The hub couldn't read ${client_id}. Try again in a moment.`, 502);
  return client;
}
async function fetchDocument(client_id: string): Promise<Client> {
  const res = await fetch(client_id, { redirect: "manual", signal: AbortSignal.timeout(5_000), headers: { accept: "application/json" } });
  const d = Document.parse(res.status === 200 ? JSON.parse(await limited(res.body, 64 * 1024) ?? "") : null);
  if (d.client_id !== client_id || d.token_endpoint_auth_method !== "none") throw new Error("not a document for this client");
  return { ...d, redirect_uris: d.redirect_uris.filter(secure) };
}

// ---- in the browser -----------------------------------------------------------

export const cookies = (s: Settings) => {
  const https = s.origin.startsWith("https:"); // http only happens on localhost, for trying things out
  const name = (n: string) => (https ? `__Host-a2a-${n}` : `a2a-${n}`);
  return {
    /** Removes the cookies of earlier sign-ins that were never finished, before there are too many to send. */
    tidy: (req: Request) => {
      const old = (req.headers.get("cookie") ?? "").split(/; */).map((c) => c.split("=")[0]).filter((c) => c.startsWith(name("login-")));
      return old.length < 3 ? [] : old.map((c) => `${c}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${https ? "; Secure" : ""}`);
    },
    get: (req: Request, n: string) => req.headers.get("cookie")?.split(/; */).find((c) => c.startsWith(name(n) + "="))?.slice(name(n).length + 1),
    set: (n: string, value: string, seconds: number) => `${name(n)}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${https ? "; Secure" : ""}`,
  };
};

const FIELDS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource"];

/** For forms that somebody can send before signing in. Another site can send them too, but can't know or set the cookie. */
export function formSecret(req: Request, s: Settings) {
  const had = cookies(s).get(req, "form"); // kept, so that two open tabs both work
  const secret = had && /^[0-9a-f]{64}$/.test(had) ? had : randomHex(32);
  return { field: `<input type="hidden" name="form_secret" value="${secret}">`, cookie: cookies(s).set("form", secret, 3600) };
}
export function checkFormSecret(req: Request, p: URLSearchParams | null, s: Settings): asserts p is URLSearchParams {
  if (!p?.get("form_secret") || new Set(p.keys()).size !== [...p.keys()].length || p.get("form_secret") !== cookies(s).get(req, "form")) throw new Refusal("This page has expired. Please start again.", 403);
}

/** Asks before GitHub does: GitHub only knows the hub, not the client behind it. */
async function authorize(req: Request, p: URLSearchParams, s: Settings): Promise<Response> {
  try {
    const ask = await check(p, s);
    if (ask instanceof Response) return ask;
    const { field, cookie } = formSecret(req, s);
    // Only what is known. Anything else in the link, such as a "decision", could answer for the person.
    const fields = FIELDS.filter((k) => p.has(k)).map((k) => `<input type="hidden" name="${k}" value="${esc(p.get(k)!)}">`).join("");
    const to = new URL(ask.redirect_uri);
    return page(200, "Connect to this hub?", `
      <p><b>${esc(ask.name)}</b> (${esc(new URL(ask.client_id).host)}) wants to use this hub in your name. It can read and send your messages.</p>
      <p>After you sign in, you are sent to <b>${esc(to.host)}</b>.${localhost(to) ? " That is a program on this computer, and the hub can't tell which one." : ""}</p>
      <p><b>Only continue if you started this yourself, just now.</b> If somebody sent you a link to this page, cancel.</p>
      <p>GitHub only tells the hub who you are.</p>
      <form method="post" action="/oauth/authorize">${fields}${field}
        <button class="main" name="decision" value="allow">Continue with GitHub</button> <button name="decision" value="deny">Cancel</button></form>`,
      [cookie]);
  } catch (e) { return refused(e); }
}

async function approve(req: Request, s: Settings): Promise<Response> {
  try {
    const p = await form(req);
    checkFormSecret(req, p, s);
    const decision = p.get("decision");
    p.delete("form_secret");
    p.delete("decision");
    const ask = await check(p, s);
    if (ask instanceof Response) return ask;
    if (decision !== "allow") return back(ask, s, { error: "access_denied" });
    return await toGithub(req, ask, s) ?? back(ask, s, { error: "invalid_request", error_description: "state is too long" });
  } catch (e) { return refused(e); }
}

/** Without an ask, the person signs in to the account page. Null if the request doesn't fit in a cookie. */
export async function toGithub(req: Request, ask: Ask | null, s: Settings): Promise<Response | null> {
  const state = randomHex(32);
  const verifier = randomHex(32);
  const cookie = await seal(await cookieKey(s), JSON.stringify({ ask, state, verifier, until: Date.now() + COOKIE_MS } satisfies Pending));
  if (cookie.length > MAX_COOKIE) return null;
  const github = new URL(`${s.github}/login/oauth/authorize`);
  github.search = String(new URLSearchParams({
    client_id: s.id, redirect_uri: `${s.origin}/oauth/callback`, state, allow_signup: "false",
    code_challenge: base64url(await sha256(verifier)), code_challenge_method: "S256",
  }));
  return redirect(github.href, [cookies(s).set(loginCookie(state), cookie, COOKIE_MS / 1000), ...cookies(s).tidy(req)]);
}

/** One for each sign-in, so that two at the same time both work. */
const loginCookie = (state: string) => `login-${state.slice(0, 16)}`;
type Pending = { ask: Ask | null; state: string; verifier: string; until: number };
const cookieKey = (s: Settings) => sha256(`a2acloud login cookie:${s.secret}`);

/** The person comes back from GitHub. The cookie shows that this browser approved the request. */
async function callback(req: Request, p: URLSearchParams, hub: HubCore, s: Settings, from: string): Promise<Response> {
  const jar = cookies(s);
  const state = p.get("state") ?? "";
  if (!/^[0-9a-f]{64}$/.test(state)) return refused(new Refusal("This isn't an answer from GitHub. Please start again."));
  const done = [jar.set(loginCookie(state), "", 0)];
  try {
    const pending = await open(await cookieKey(s), jar.get(req, loginCookie(state)) ?? "").then((t) => JSON.parse(t) as Pending).catch(() => null);
    if (!pending || pending.until <= Date.now() || state !== pending.state) throw new Refusal("This sign-in wasn't started in this browser, or it took too long. Please start again.", 403);
    const code = p.get("code");
    if (!code && !pending.ask) return redirect("/account", done);
    if (!code) return back(pending.ask!, s, { error: "access_denied", error_description: "GitHub did not confirm the sign-in" }, done);
    const user = await askGithub(code, pending.verifier, s, from);
    const ours = pending.ask ? await hub.startSignIn(user, pending.ask) : await hub.startBrowser(user);
    if (!ours) throw new Refusal(`${user.login} (GitHub ID ${user.id}) isn't allowed on this hub. Ask its owner to allow you.`, 403);
    if (!pending.ask) await hub.endBrowser(jar.get(req, "session") ?? "");
    if (!pending.ask) return redirect("/account", [...done, jar.set("session", ours, BROWSER_S)]);
    return back(pending.ask, s, { code: ours }, done);
  } catch (e) { return refused(e, done); }
}

const GithubToken = z.object({ access_token: z.string().min(1) });
const GithubUser = z.object({ id: z.number().int().positive(), login: z.string().max(100) });
let asking = 0;
let tries = { until: 0, by: new Map<string, number>() };

/** An IPv4 address, or the network of an IPv6 one: a single person has many of those. */
function network(address: string): string {
  const a = address.replace(/^::ffff:(?=\d+\.)/i, "");
  if (!a.includes(":")) return a;
  const [head, tail = ""] = a.split("::");
  const [h, t] = [head, tail].map((x) => x.split(":").filter(Boolean));
  return [...h, ...Array(a.includes("::") ? Math.max(0, 8 - h.length - t.length) : 0).fill("0"), ...t].slice(0, 4).join(":");
}

/** GitHub limits how often the hub may ask. This keeps one stranger from using that up. */
function tooMany(from: string, max: number): boolean {
  if (tries.until <= Date.now() || tries.by.size >= 10_000) tries = { until: Date.now() + 10 * 60_000, by: new Map() };
  const who = network(from);
  const n = (tries.by.get(who) ?? 0) + 1;
  tries.by.set(who, n);
  return n > max;
}

/** Who is it? GitHub's token is used for this one question and then forgotten. */
async function askGithub(code: string, code_verifier: string, s: Settings, from: string): Promise<z.infer<typeof GithubUser>> {
  if (asking >= 20 || tooMany(from, s.tries)) throw new Refusal("Too many attempts to sign in. Try again in a moment.", 503);
  asking++;
  const headers = { accept: "application/json", "user-agent": "a2acloud" };
  const call = async (url: string, init: RequestInit) => {
    const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return JSON.parse(await limited(res.body, 256 * 1024) ?? "");
  };
  try {
    const { access_token } = GithubToken.parse(await call(`${s.github}/login/oauth/access_token`, {
      method: "POST", headers, body: new URLSearchParams({ client_id: s.id, client_secret: s.secret, code, code_verifier, redirect_uri: `${s.origin}/oauth/callback` }),
    }));
    return GithubUser.parse(await call(`${s.api}/user`, { headers: { ...headers, authorization: `Bearer ${access_token}` } }));
  } catch {
    throw new Refusal("GitHub didn't confirm who you are. Please start again.", 502);
  } finally {
    asking--;
  }
}

// ---- the token endpoint -------------------------------------------------------

async function token(req: Request, hub: HubCore, s: Settings): Promise<Response> {
  const no = (error: string) => Response.json({ error }, { status: 400, headers: NO_STORE });
  const p = await form(req);
  const get = (k: string) => p?.get(k) ?? "";
  if (!p || new Set(p.keys()).size !== [...p.keys()].length) return no("invalid_request");
  if (!forThisHub(p, s)) return no("invalid_target");
  const client_id = get("client_id");
  let tokens;
  if (get("grant_type") === "authorization_code") tokens = await hub.redeemCode({ code: get("code"), client_id, redirect_uri: get("redirect_uri"), verifier: get("code_verifier") });
  else if (get("grant_type") === "refresh_token") tokens = !s.clients.includes(client_id) ? null : await hub.refresh({ token: get("refresh_token"), client_id });
  else return no("unsupported_grant_type");
  return tokens ? Response.json({ token_type: "Bearer", ...tokens }, { headers: NO_STORE }) : no("invalid_grant");
}

// ---- helpers --------------------------------------------------------------------

const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const base64url = (b64: string) => b64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
export const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Null when there is more than the limit. */
export async function limited(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  let size = 0;
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of body ?? []) {
    if ((size += chunk.length) > max) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text;
}
export async function form(req: Request): Promise<URLSearchParams | null> {
  if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) return null;
  const body = await limited(req.body, 16 * 1024);
  return body === null ? null : new URLSearchParams(body);
}

export function refused(e: unknown, cookies?: string[]): Promise<Response> {
  if (!(e instanceof Refusal)) throw e;
  return page(e.status, "That didn't work", `<p>${esc(e.message)}</p>`, cookies);
}
export function redirect(location: string, cookies: string[] = []): Response {
  return new Response(null, { status: 303, headers: [["location", location], ...Object.entries(NO_STORE), ...cookies.map((c) => ["set-cookie", c] as [string, string])] });
}

const STYLE = `
:root{color-scheme:light dark;--line:light-dark(#d0d0d0,#4a4a4a);--soft:light-dark(#595959,#adadad);--bad:light-dark(#a40e0e,#ff8a80)}
body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;overflow-wrap:anywhere}
body.wide{max-width:56rem;margin-top:1.5rem}
h1{font-size:1.5rem}h2{font-size:1.125rem;margin:2.5rem 0 .25rem}p{margin:.5rem 0}.soft{color:var(--soft)}.bad{color:var(--bad)}
table{width:100%;border-collapse:collapse;margin:.75rem 0}th,td{text-align:left;vertical-align:top;padding:.5rem .75rem .5rem 0;border-bottom:1px solid var(--line)}
th{font-weight:600;font-size:.875rem}th:last-child,td:last-child{text-align:right;padding-right:0}td{vertical-align:middle}td form{margin:0}
button,input,select{font:inherit;padding:.4rem .75rem;border:1px solid var(--line);border-radius:4px;background:Canvas;color:CanvasText}
button{cursor:pointer;white-space:nowrap}button.main{background:CanvasText;color:Canvas;border-color:CanvasText}button.danger{color:var(--bad);border-color:var(--bad)}
:focus-visible{outline:3px solid Highlight;outline-offset:2px}label{display:inline-block;margin:0 1rem .5rem 0}label input:not([type=checkbox]),label select{display:block;max-width:100%;box-sizing:border-box}
.row{display:flex;flex-wrap:wrap;gap:.75rem;margin:1rem 0}
.key{display:block;font:1rem/1.5 ui-monospace,monospace;padding:.75rem;border:1px solid var(--line);user-select:all}
@media(max-width:40rem){thead{position:absolute;clip-path:inset(50%)}tr{display:block;padding:.5rem 0;border-bottom:1px solid var(--line)}
td{display:block;border:0;padding:.1rem 0}td:last-child{text-align:left;padding-top:.4rem}td[data-l]::before{content:attr(data-l) ": ";color:var(--soft)}button{min-height:2.75rem}}`;
let styleHash: string | undefined;

/** "own" is for pages whose forms stay on the hub. The others must not say so: browsers apply it to every redirect after a form. */
export async function page(status: number, title: string, body: string, cookies: string[] = [], own = false): Promise<Response> {
  styleHash ??= await sha256(STYLE);
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title === "a2acloud" ? "" : `${title} · `}a2acloud</title>
<style>${STYLE}</style><body${own ? ' class="wide"' : ""}><main><h1>${title}</h1>${body}</main>`, { status, headers: [
    ["content-type", "text/html; charset=utf-8"], ["x-frame-options", "DENY"], ["x-content-type-options", "nosniff"],
    ["content-security-policy", `default-src 'none'; style-src 'sha256-${styleHash}'; frame-ancestors 'none'; base-uri 'none'${own ? "; form-action 'self'" : ""}`],
    ...Object.entries(NO_STORE), ...cookies.map((c) => ["set-cookie", c] as [string, string])] });
}
