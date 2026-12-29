// The page where someone manages their own access. No JavaScript: a GET shows, a POST changes. The reasons are in docs/account-page.md.
import { hmac, randomHex } from "./crypto.ts";
import type { Browser, HubCore } from "./hub.ts";
import { checkFormSecret, cookies, esc, form, formSecret, page, redirect, Refusal, refused, type Settings, toGithub } from "./login.ts";

export async function handleAccount(req: Request, url: URL, hub: HubCore, s: Settings): Promise<Response | undefined> {
  if (url.pathname !== "/account" || (req.method !== "GET" && req.method !== "POST")) return;
  try {
    const p = req.method === "POST" ? await form(req) : null;
    // Read after the body, which can take a while to arrive.
    const token = cookies(s).get(req, "session") ?? "";
    const me = await hub.browser(token);
    if (!me) {
      if (p?.get("action") !== "sign-in") return signIn(req, s, req.method === "POST" ? 403 : 200);
      checkFormSecret(req, p, s);
      return (await toGithub(req, null, s))!;
    }
    // Other sites can send this form with the cookie, but can't read the cookie to compute this.
    const secret = await hmac(token, "account form");
    if (req.method === "GET") return show(hub, me, secret);
    if (p?.get("action") === "sign-in") return redirect("/account");
    if (p?.get("secret") !== secret) throw new Refusal("This page has expired. Go back, reload it and try again.", 403);
    return await change(hub, me, secret, p, s);
  } catch (e) { return refused(e); }
}

function signIn(req: Request, s: Settings, status: number) {
  const { field, cookie } = formSecret(req, s);
  return page(status, "Your account", `<p>Manage your API keys and connected apps on this hub.</p>
    <form method="post" action="/account">${field}<button class="main" name="action" value="sign-in">Sign in with GitHub</button></form>`, [cookie]);
}

// ---- what it shows ----------------------------------------------------------

const DAY = 24 * 3_600_000;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const exact = (t: number) => `${day(t)} ${new Date(t).toISOString().slice(11, 16)} UTC`;
const time = (t: number, words: string) => `<time datetime="${new Date(t).toISOString()}">${words}</time>`;
function ago(t: number | null): string {
  if (t === null) return "never";
  const min = Math.floor((Date.now() - t) / 60_000);
  return time(t, min < 60 ? "within the hour" : min < 1440 ? `${Math.floor(min / 60)} h ago` : day(t));
}
const table = (head: string[], rows: string[][]) => `<table role="table"><thead role="rowgroup"><tr role="row">${head.map((h) => `<th role="columnheader" scope="col">${h}</th>`).join("")}<th role="columnheader"><span class="soft">Action</span></th></tr></thead>
  <tbody role="rowgroup">${rows.map((r) => `<tr role="row">${r.map((c, i) => `<td role="cell"${head[i] ? ` data-l="${head[i]}"` : ""}>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
/** A form with one button. */
const button = (secret: string, action: string, label: string, more: Record<string, string> = {}, kind = "", about = "") => `<form method="post" action="/account">${hidden({ secret, ...more })}
  <button name="action" value="${action}"${kind && ` class="${kind}"`}${about && ` aria-label="${label} ${esc(about)}"`}>${label}</button></form>`;
const hidden = (fields: Record<string, string>) => Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("");

function show(hub: HubCore, me: Browser, secret: string) {
  const keys = hub.listKeys(me.account);
  const apps = hub.listApps(me.account);
  return page(200, "Your account", `
    <p>You are <b>${esc(me.account)}</b> on this hub, signed in as <b>${esc(me.github_login)}</b> on GitHub.</p>
    <h2>API keys</h2>
    <p class="soft">For scripts and apps that can't sign in. Whoever has a key can read and send your messages.</p>
    ${keys.length ? table(["Name", "Created", "Last used", "Ends"], keys.map((k) => [
      esc(k.name), k.created_at === null ? "unknown" : time(k.created_at, day(k.created_at)), ago(k.last_used_at),
      k.expires_at === null ? "never" : k.expires_at <= Date.now() ? `<span class="bad">ended ${day(k.expires_at)}</span>` : time(k.expires_at, day(k.expires_at)),
      button(secret, "revoke-key", "Revoke", { id: k.id }, "", k.name),
    ])) : "<p>You have no keys.</p>"}
    <form method="post" action="/account">${hidden({ secret, id: randomHex(16) })}
      <label>Name of the new key <input name="name" required maxlength="60" autocomplete="off"></label>
      <label>Ends <select name="days"><option value="30">in 30 days</option><option value="90" selected>in 90 days</option><option value="365">in a year</option><option value="">never</option></select></label>
      <label><button name="action" value="create-key">Create key</button></label></form>
    <h2>Connected apps</h2>
    <p class="soft">Each time you connect an app, on any device, it is listed here.</p>
    ${apps.length ? table(["App", "Connected", "Last used"], apps.map((a) => [
      `${esc(a.client_name)} <span class="soft">${esc(new URL(a.client_id).host)}</span>`, time(a.created_at, exact(a.created_at)), ago(a.used_at),
      button(secret, "disconnect-app", "Disconnect", { id: a.id }, "", `${a.client_name}, connected ${exact(a.created_at)}`),
    ])) : "<p>No app is connected.</p>"}`, [], true);
}

// ---- what it changes --------------------------------------------------------

const BACK = `<p><a href="/account">Back to your account</a></p>`;

async function change(hub: HubCore, me: Browser, secret: string, p: URLSearchParams, _s: Settings): Promise<Response> {
  const action = p.get("action") ?? "";
  const id = p.get("id") ?? "";
  /** Says what will happen, and asks. True once the person has agreed. */
  const sure = p.get("sure") === "yes";
  const ask = (title: string, what: string, label: string) => page(200, title, `${what}
    <div>${button(secret, action, label, { id, sure: "yes" }, "danger")}</div><p><a href="/account">Cancel</a></p>`, [], true);
  const gone = () => { throw new Refusal("That doesn't exist any more. Go back and reload the page.", 404); };

  if (action === "create-key") {
    const name = (p.get("name") ?? "").trim();
    const days = p.get("days") ? Number(p.get("days")) : null;
    if (!name || name.length > 60 || /\p{Cc}/u.test(name)) throw new Refusal("Give the key a name of up to 60 characters.");
    if (!/^[0-9a-f]{32}$/.test(id) || (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650))) throw new Refusal("Something is wrong with this form. Go back and reload the page.");
    const r = await hub.createKey(me, { id, name, days });
    if (!r.ok) throw new Refusal(r.error, 409);
    return page(200, "Your new key", `<p>Copy the key <b>${esc(name)}</b> now. It isn't shown again.</p><code class="key">${r.token}</code>
      <p class="soft">Keep it like a password.${days === null ? " It works until you revoke it." : ` It works until ${day(Date.now() + days * DAY)}.`}</p>${BACK}`, [], true);
  }
  if (action === "revoke-key") {
    const key = hub.listKeys(me.account).find((k) => k.id === id) ?? gone();
    if (!sure) return ask("Revoke this key?", `<p>Whatever uses <b>${esc(key.name)}</b> is cut off at once, also while it waits for a message. Triggers that were set with this key end too. This can't be undone.</p>`, "Revoke key");
    hub.revokeKey(me.account, id);
    return redirect("/account");
  }
  if (action === "disconnect-app") {
    const app = hub.listApps(me.account).find((a) => a.id === id) ?? gone();
    if (!sure) return ask("Disconnect this app?", `<p><b>${esc(app.client_name)}</b>, connected ${exact(app.created_at)}, is cut off at once, also while it waits for a message. Its sessions stay in the list. To use the hub again, it has to sign in again.</p>`, "Disconnect");
    hub.disconnectApp(me.account, id);
    return redirect("/account");
  }
  throw new Refusal("The hub doesn't know this action.");
}
