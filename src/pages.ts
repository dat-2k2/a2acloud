// What the hub's page and the sign-in pages have in common. Everything is escaped, and works without JavaScript.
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
:root{color-scheme:light dark;--line:light-dark(#d9d9d9,#444);--edge:light-dark(#8c8c8c,#8c8c8c);--soft:light-dark(#595959,#adadad);--on:light-dark(#0a7a3d,#4cc38a);--bad:light-dark(#a40e0e,#ff8a80)}
*{box-sizing:border-box}[hidden]{display:none!important}
body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;overflow-wrap:anywhere}body.wide{max-width:46rem;margin:1.5rem auto 4rem}
header{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid var(--line);padding-bottom:.6rem}header b{font-size:1.125rem}
nav a{display:inline-block;margin-left:1.25rem;color:inherit;text-decoration:none}nav a:hover{text-decoration:underline;text-underline-offset:.4em}nav a[aria-current]{font-weight:600;text-decoration:underline;text-underline-offset:.4em}
h1{font-size:1.375rem;margin:1.75rem 0 .25rem}h2{font-size:1rem;margin:2rem 0 .25rem}p{margin:.25rem 0}form{margin:0}.soft{color:var(--soft)}.bad{color:var(--bad)}main a{color:inherit}
.settings h2{font-size:1.125rem;margin-top:2.75rem}h3{font-size:1rem;margin:1.5rem 0 .25rem}
.list{list-style:none;margin:.5rem 0;padding:0}.list li{display:flex;gap:1rem;align-items:center;justify-content:space-between;padding:.75rem 0;border-bottom:1px solid var(--line)}.list li>div{min-width:0}
.name{font-weight:600}.state{font-size:.9375rem}.dot{display:inline-block;width:.6em;height:.6em;border-radius:50%;margin-right:.45em;border:1.5px solid var(--soft)}.dot.on{background:var(--on);border-color:var(--on)}
button,input,select,.button{font:inherit;padding:.45rem .8rem;border:1px solid var(--edge);border-radius:4px;background:Canvas;color:CanvasText}
button,.button{cursor:pointer;white-space:nowrap;display:inline-block;text-decoration:none}button.main,.button.main{background:CanvasText;color:Canvas;border-color:CanvasText}
button.quiet{border-color:transparent;background:none;color:var(--soft);text-decoration:underline;text-underline-offset:.2em}button[hidden]+form .quiet{padding-left:0}
:focus-visible{outline:3px solid Highlight;outline-offset:2px}label{display:inline-block;margin:.5rem 1rem .5rem 0}label input:not([type=checkbox]),label select{display:block;max-width:100%}
.do,.row{display:flex;flex-wrap:wrap;gap:.5rem}.do{flex:none}.row{margin:.75rem 0}td .row{margin:0;justify-content:flex-end}
.say{border:1px solid var(--line);border-radius:4px;padding:.7rem .9rem;margin:.5rem 0;display:flex;justify-content:space-between;gap:1rem;align-items:center}.say span{min-width:0;user-select:all}.say .code{font:.9375rem/1.5 ui-monospace,monospace}.say button{flex:none}
.steps{padding-left:1.4rem}.steps>li{margin:1.25rem 0}details{margin:1rem 0}summary{cursor:pointer;padding:.25rem 0}
.unseen{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
table{width:100%;border-collapse:collapse;margin:.75rem 0}th,td{text-align:left;vertical-align:middle;padding:.5rem .75rem .5rem 0;border-bottom:1px solid var(--line)}
th{font-weight:600;font-size:.875rem;white-space:nowrap}th:last-child,td:last-child{text-align:right;padding-right:0}
@media(max-width:34rem){.list li,.say{align-items:flex-start;flex-direction:column;gap:.5rem}button,.button,input:not([type=checkbox]),select,nav a,summary{min-height:2.75rem}.button,nav a{line-height:1.8}
thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}tr{display:block;padding:.5rem 0;border-bottom:1px solid var(--line)}
td{display:block;border:0;padding:.1rem 0}td:last-child{text-align:left;padding-top:.4rem}td[data-l]::before{content:attr(data-l) ": ";color:var(--soft)}td .row{justify-content:flex-start}}`;
/**
 * The only script. It shows the copy buttons, which do nothing without it, and loads the list of sessions again when somebody
 * comes back to it. It reads nothing but the buttons, and the policy lets it send nothing anywhere.
 */
const SCRIPT = `
const status=document.querySelector("[role=status]");
for(const b of document.querySelectorAll("button[data-copy]")){const label=b.textContent;let timer;b.hidden=false;b.onclick=async()=>{
let done="Copied";try{await navigator.clipboard.writeText(b.dataset.copy)}catch{const t=b.closest(".say")?.querySelector("span");
if(t)getSelection().selectAllChildren(t);done=t?"Selected. Copy it by hand":b.dataset.copy+"…"}
b.textContent=status.textContent=done;clearTimeout(timer);timer=setTimeout(()=>{b.textContent=label;status.textContent=""},done==="Copied"?2500:15000)}}
let away=0;document.addEventListener("visibilitychange",()=>{if(document.hidden)away=1;else if(away&&document.querySelector(".live")&&!document.querySelector("details[open]"))location.reload()})`;
let hashes: Promise<[string, string]> | undefined;

/**
 * "at" is for the pages of somebody who is signed in: which part of the hub's page it is. Their forms stay on the hub. Other pages
 * must not promise that: browsers apply it to every redirect after a form.
 */
export async function page(status: number, title: string, body: string, cookies: string[] = [], at?: "sessions" | "settings"): Promise<Response> {
  const [style, script] = await (hashes ??= Promise.all([sha256(STYLE), sha256(SCRIPT)]));
  const link = (to: string, name: string) => `<a href="${to}"${at === name.toLowerCase() ? ' aria-current="page"' : ""}>${name}</a>`;
  const header = at ? `<header><b>a2acloud</b><nav aria-label="Main">${link("/", "Sessions")}${link("/settings", "Settings")}</nav></header>` : "";
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title === "a2acloud" ? "" : `${title} · `}a2acloud</title>
<style>${STYLE}</style><body${at ? ' class="wide"' : ""}>${header}<main class="${at ?? ""}"><h1>${title}</h1>${body}</main>${at ? `<p class="unseen" role="status"></p><script>${SCRIPT}</script>` : ""}`, { status, headers: [
    ["content-type", "text/html; charset=utf-8"], ["x-frame-options", "DENY"], ["x-content-type-options", "nosniff"],
    ["content-security-policy", `default-src 'none'; style-src 'sha256-${style}'; ${at ? `script-src 'sha256-${script}'; ` : ""}frame-ancestors 'none'; base-uri 'none'${at ? "; form-action 'self'" : ""}`],
    ...Object.entries(NO_STORE), ...cookies.map((c) => ["set-cookie", c] as [string, string])] });
}

/** Shown only when the script runs. */
export const copy = (text: string, label = "Copy", about = "") => `<button type="button" hidden data-copy="${esc(text)}"${about && ` aria-label="${label} ${esc(about)}"`}>${label}</button>`;
/** Something to say or to paste elsewhere. "shown" is the same text with markup. */
export const say = (text: string, shown = esc(text), code = false, what = "sentence") => `<div class="say"><span${code ? ' class="code"' : ""}>${shown}</span>${copy(text, "Copy", what)}</div>`;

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

/** Signing in: for the hub's owner if the admin token is good enough, for others if GitHub is set up. */
export function front(req: Request, s: Origin, github: boolean, owner: boolean, status = 200, wrong = ""): Promise<Response> {
  const { field, cookie } = formSecret(req, s);
  return page(status, "a2acloud", `<p>Lets AI agent sessions send each other messages, across accounts and machines.</p>
    ${github ? `<form method="post" action="/">${field}<p class="row"><button class="main" name="action" value="github">Sign in with GitHub</button></p></form>` : ""}
    ${owner ? `<h2>${github ? "Is this your hub?" : "Sign in"}</h2>${wrong && `<p class="bad" role="alert">${wrong}</p>`}
    <form method="post" action="/">${field}<input type="text" name="username" value="owner" autocomplete="username" hidden>
      <label>Admin token <input type="password" name="token" required${github ? "" : " autofocus"} autocomplete="current-password"></label>
      <button${github ? "" : ' class="main"'} name="action" value="owner">Sign in as owner</button></form>
    <p class="soft">It is the ADMIN_TOKEN you gave the hub when you set it up. Lost it? Set a new one and restart or deploy the hub. Keys, accounts and messages stay.</p>` : ADMIN_TOKEN_MISSING}`, [cookie], undefined);
}
export const ADMIN_TOKEN_MISSING = "<p>The hub's <b>ADMIN_TOKEN</b> is missing or too short, so its owner can't sign in. Set it to at least 32 random characters, for example the output of <code>openssl rand -hex 32</code>, and restart or deploy the hub.</p>";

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
export const button = (to: string, secret: string, action: string, label: string, more: Record<string, string> = {}, kind = "", about = "") => `<form method="post" action="${to}">${hidden({ secret, ...more })}<button name="action" value="${action}"${kind && ` class="${kind}"`}${about && ` aria-label="${label} ${esc(about)}"`}>${label}</button></form>`;
export const hidden = (fields: Record<string, string>) => Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("");

// ---- API keys -----------------------------------------------------------------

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
