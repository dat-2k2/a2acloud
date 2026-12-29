// What the account page, the owner's page and the sign-in pages have in common. No JavaScript, and everything is escaped.
import { randomHex, sha256 } from "./crypto.ts";
import type { ApiKey } from "./hub.ts";

/** Where browsers reach the hub. */
export type Origin = { origin: string };
export const localhost = (u: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);

/** Something that is shown to the person instead of being sent to the client. */
export class Refusal extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export const cookies = (s: Origin) => {
  const https = s.origin.startsWith("https:"); // http only happens on localhost, for trying things out
  const name = (n: string) => (https ? `__Host-a2a-${n}` : `a2a-${n}`);
  return {
    /** Removes the cookies of earlier sign-ins that were never finished, before there are too many to send. */
    tidy: (req: Request) => {
      const old = (req.headers.get("cookie") ?? "").split(/; */).map((c) => c.split("=")[0]).filter((c) => c.startsWith(name("login-")));
      return old.length < 3 ? [] : old.map((c) => `${c}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${https ? "; Secure" : ""}`);
    },
    get: (req: Request, n: string) => req.headers.get("cookie")?.split(/; */).find((c) => c.startsWith(name(n) + "="))?.slice(name(n).length + 1),
    set: (n: string, value: string, seconds: number, site = "Lax") => `${name(n)}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=${site}${https ? "; Secure" : ""}`,
  };
};

/** For forms that somebody can send before signing in. Another site can send them too, but can't know or set the cookie. */
export function formSecret(req: Request, s: Origin) {
  const had = cookies(s).get(req, "form"); // kept, so that two open tabs both work
  const secret = had && /^[0-9a-f]{64}$/.test(had) ? had : randomHex(32);
  return { field: `<input type="hidden" name="form_secret" value="${secret}">`, cookie: cookies(s).set("form", secret, 3600) };
}
export function checkFormSecret(req: Request, p: URLSearchParams | null, s: Origin): asserts p is URLSearchParams {
  if (!p?.get("form_secret") || new Set(p.keys()).size !== [...p.keys()].length || p.get("form_secret") !== cookies(s).get(req, "form")) throw new Refusal("This page has expired. Please start again.", 403);
}

export const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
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

export function refused(e: unknown, cookies?: string[], back?: string): Promise<Response> {
  if (!(e instanceof Refusal)) throw e;
  return page(e.status, "That didn't work", `<p>${esc(e.message)}</p>${back ? `<p><a href="${back}">Back</a></p>` : ""}`, cookies);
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
th{font-weight:600;font-size:.875rem;white-space:nowrap}th:last-child,td:last-child{text-align:right;padding-right:0}td{vertical-align:middle}td form{margin:0}
button,input,select{font:inherit;padding:.4rem .75rem;border:1px solid var(--line);border-radius:4px;background:Canvas;color:CanvasText}
button{cursor:pointer;white-space:nowrap}button.main{background:CanvasText;color:Canvas;border-color:CanvasText}button.danger{color:var(--bad);border-color:var(--bad)}
:focus-visible{outline:3px solid Highlight;outline-offset:2px}label{display:inline-block;margin:0 1rem .5rem 0}label input:not([type=checkbox]),label select{display:block;max-width:100%;box-sizing:border-box}
.row{display:flex;flex-wrap:wrap;gap:.75rem;margin:1rem 0}.row.end{justify-content:flex-end;margin:0}
.key{display:block;font:1rem/1.5 ui-monospace,monospace;padding:.75rem;border:1px solid var(--line);user-select:all}
@media(max-width:40rem){thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}tr{display:block;padding:.5rem 0;border-bottom:1px solid var(--line)}
td{display:block;border:0;padding:.1rem 0}td:last-child{text-align:left;padding-top:.4rem}td[data-l]::before{content:attr(data-l) ": ";color:var(--soft)}button{min-height:2.75rem}.row.end{justify-content:flex-start}}`;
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

/** An IPv4 address, or the network of an IPv6 one: a single person has many of those. */
function network(address: string): string {
  // Some proxies add the port.
  const a = address.replace(/^\[(.*)\](:\d+)?$/, "$1").replace(/^::ffff:(?=\d+\.)/i, "").replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, "$1");
  if (!a.includes(":")) return a;
  const [head, tail = ""] = a.split("::");
  const [h, t] = [head, tail].map((x) => x.split(":").filter(Boolean));
  return [...h, ...Array(a.includes("::") ? Math.max(0, 8 - h.length - t.length) : 0).fill("0"), ...t].slice(0, 4).join(":");
}

/** Counts attempts for each network, for 10 minutes. */
export function limiter() {
  let now = { until: 0, by: new Map<string, number>() };
  const count = (from: string) => (now.until > Date.now() ? now.by.get(network(from)) ?? 0 : 0);
  return {
    count,
    add(from: string): number {
      if (now.until <= Date.now() || now.by.size >= 10_000) now = { until: Date.now() + 10 * 60_000, by: new Map() };
      now.by.set(network(from), count(from) + 1);
      return count(from);
    },
    /** Takes back one attempt. */
    undo: (from: string) => { now.by.set(network(from), Math.max(0, count(from) - 1)); },
  };
}

/** Signing in: for the hub's owner always, for others if GitHub is set up. */
export function front(req: Request, s: Origin, github: boolean, status = 200): Promise<Response> {
  const { field, cookie } = formSecret(req, s);
  return page(status, "a2acloud", `<p>Lets AI agent sessions send each other messages, across accounts and machines.</p>
    ${github ? `<h2>Your account</h2><p>Manage your API keys, connected apps and sessions.</p>
    <form method="post" action="/account">${field}<button class="main" name="action" value="sign-in">Sign in with GitHub</button></form>` : ""}
    <h2>${github ? "Is this your hub?" : "Sign in"}</h2>
    <form method="post" action="/owner">${field}<input type="text" name="username" value="owner" autocomplete="username" hidden>
      <label>Admin token <input type="password" name="token" required autocomplete="current-password"></label>
      <button${github ? "" : ' class="main"'} name="action" value="sign-in">Sign in as owner</button></form>
    <p class="soft">It is the ADMIN_TOKEN you gave the hub when you set it up. Lost it? Set a new one and restart or deploy the hub. Keys, accounts and messages stay.</p>`, [cookie], !github);
}

// ---- lists ------------------------------------------------------------------

export const DAY = 24 * 3_600_000;
export const day = (t: number) => new Date(t).toISOString().slice(0, 10);
export const exact = (t: number) => `${day(t)} ${new Date(t).toISOString().slice(11, 16)} UTC`;
export const time = (t: number, words: string) => `<time datetime="${new Date(t).toISOString()}">${words}</time>`;
export function ago(t: number | null): string {
  if (t === null) return "never";
  const min = Math.floor((Date.now() - t) / 60_000);
  return time(t, min < 60 ? "within the hour" : min < 1440 ? `${Math.floor(min / 60)} h ago` : day(t));
}
export const table = (head: string[], rows: string[][]) => `<table role="table"><thead role="rowgroup"><tr role="row">${head.map((h) => `<th role="columnheader" scope="col">${h}</th>`).join("")}<th role="columnheader"><span class="soft">Action</span></th></tr></thead>
  <tbody role="rowgroup">${rows.map((r) => `<tr role="row">${r.map((c, i) => `<td role="cell"${head[i] ? ` data-l="${head[i]}"` : ""}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
/** A form with one button. */
export const button = (to: string, secret: string, action: string, label: string, more: Record<string, string> = {}, kind = "", about = "") => `<form method="post" action="${to}">${hidden({ secret, ...more })}
  <button name="action" value="${action}"${kind && ` class="${kind}"`}${about && ` aria-label="${label} ${esc(about)}"`}>${label}</button></form>`;
export const hidden = (fields: Record<string, string>) => Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("");

/** What happens when somebody writes to this session, and what to do if it doesn't answer. */
export function answers(a: { reachable: string; direction?: string }): string {
  const what = a.reachable === "now" || a.reachable === "soon" ? "It reads it within 30 seconds"
    : a.reachable === "starts_new_session" ? "A new session starts and reads it"
    : a.direction === "bidirectional" ? "It isn't waiting. Tell it: wait for messages" : "It can't be woken. Tell it: check your inbox";
  return `${a.direction || a.reachable !== "when_it_checks" ? what : "It isn't waiting. Tell it: check your inbox"}${
    a.direction ? `<br><span class="soft">${a.direction === "one_way" ? "one-way" : "bidirectional"}</span>` : ""}`;
}

// ---- API keys, the same on both pages ---------------------------------------

export const KEY_HEAD = ["Name", "Created", "Last used", "Ends"];
export const keyCells = (k: ApiKey) => [
  `<bdi>${esc(k.name)}</bdi>`, k.created_at === null ? "unknown" : time(k.created_at, day(k.created_at)), ago(k.last_used_at),
  k.expires_at === null ? "never" : k.expires_at <= Date.now() ? `<span class="bad">ended ${day(k.expires_at)}</span>` : time(k.expires_at, day(k.expires_at)),
];
export const newKeyFields = () => `${hidden({ form: randomHex(16) })}
  <label>Name of the new key <input name="name" required maxlength="60" autocomplete="off"></label>
  <label>Ends <select name="days"><option value="30">in 30 days</option><option value="90" selected>in 90 days</option><option value="365">in a year</option><option value="">never</option></select></label>
  <button name="action" value="create-key">Create key</button>`;
/** "form" makes sure that sending the same form twice doesn't create two keys. */
export function readNewKey(p: URLSearchParams): { form: string; name: string; days: number | null } {
  const name = (p.get("name") ?? "").trim();
  const days = p.get("days") ? Number(p.get("days")) : null;
  const form = p.get("form") ?? "";
  if (!name || name.length > 60 || /\p{C}/u.test(name)) throw new Refusal("Give the key a name of up to 60 characters, without invisible ones.");
  if (!/^[0-9a-f]{32}$/.test(form) || (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650))) throw new Refusal("Something is wrong with this form. Go back and reload the page.");
  return { form, name, days };
}
export const worksUntil = (days: number | null) => (days === null ? "It works until it is revoked." : `It works until ${day(Date.now() + days * DAY)}.`);
