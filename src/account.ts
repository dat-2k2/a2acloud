// The page where someone manages their own access. No JavaScript: a GET shows, a POST changes. The reasons are in docs/account-page.md.
import { hmac, randomHex } from "./crypto.ts";
import type { Browser, HubCore } from "./hub.ts";
import { checkFormSecret, cookies, esc, form, formSecret, page, redirect, Refusal, refused, type Settings, toGithub } from "./login.ts";

export async function handleAccount(req: Request, url: URL, hub: HubCore, s: Settings): Promise<Response | undefined> {
  // The page is also the hub's front door.
  if (url.pathname === "/" && req.method === "GET") return redirect("/account");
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
    return await change(req, hub, me, secret, p, s);
  } catch (e) { return refused(e); }
}

function signIn(req: Request, s: Settings, status: number) {
  const { field, cookie } = formSecret(req, s);
  return page(status, "a2acloud", `<p>Lets AI agent sessions send each other messages, across accounts and machines.</p>
    <p>Sign in to manage your API keys, connected apps and sessions.</p>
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

const REACHABLE = { now: "now", soon: "within 30 s", starts_new_session: "starts a new session", when_it_checks: "when it checks" };

function show(hub: HubCore, me: Browser, secret: string) {
  const keys = hub.listKeys(me.account);
  const apps = hub.listApps(me.account);
  const sessions = hub.listSessions(me.account);
  return page(200, "Your account", `
    <p>You are <b>${esc(me.account)}</b> on this hub, signed in as <b>${esc(me.github_login)}</b> on GitHub.</p>
    <h2>API keys</h2>
    <p class="soft">For scripts and apps that can't sign in. Whoever has a key can read and send your messages.</p>
    ${keys.length ? table(["Name", "Created", "Last used", "Ends"], keys.map((k) => [
      `<bdi>${esc(k.name)}</bdi>`, k.created_at === null ? "unknown" : time(k.created_at, day(k.created_at)), ago(k.last_used_at),
      k.expires_at === null ? "never" : k.expires_at <= Date.now() ? `<span class="bad">ended ${day(k.expires_at)}</span>` : time(k.expires_at, day(k.expires_at)),
      button(secret, "revoke-key", "Revoke", { id: k.id }, "", k.name),
    ])) : "<p>You have no keys.</p>"}
    <form method="post" action="/account">${hidden({ secret, form: randomHex(16) })}
      <label>Name of the new key <input name="name" required maxlength="60" autocomplete="off"></label>
      <label>Ends <select name="days"><option value="30">in 30 days</option><option value="90" selected>in 90 days</option><option value="365">in a year</option><option value="">never</option></select></label>
      <button name="action" value="create-key">Create key</button></form>
    <h2>Connected apps</h2>
    <p class="soft">Each time you connect an app, on any device, it is listed here.</p>
    ${apps.length ? table(["App", "Connected", "Last used"], apps.map((a) => [
      `${esc(a.client_name)} <span class="soft">${esc(new URL(a.client_id).host)}</span>`, time(a.created_at, exact(a.created_at)), ago(a.used_at),
      button(secret, "disconnect-app", "Disconnect", { id: a.id }, "", `${a.client_name}, connected ${exact(a.created_at)}`),
    ])) : "<p>No app is connected.</p>"}
    <h2>Sessions</h2>
    <p class="soft">The addresses that others can write to. Names and descriptions come from the sessions themselves.</p>
    ${sessions.length ? table(["Address", "Description", "Client", "Last seen", "Reachable"], sessions.map((a) => [
      esc(a.address), `<bdi>${esc(a.description)}</bdi>`, `<bdi>${esc(a.client ?? "unknown")}</bdi>`, ago(Date.parse(a.last_seen)), REACHABLE[a.reachable],
      button(secret, "remove-session", "Remove", { id: a.address }, "", a.address),
    ])) : "<p>You have no sessions.</p>"}
    <h2>Account</h2>
    <p>GitHub user <b>${esc(me.github_login)}</b>, number ${me.github_id}.</p>
    <div class="row">${button(secret, "sign-out", "Sign out here")}${button(secret, "sign-out-everywhere", "Sign out everywhere")}${button(secret, "delete-account", "Delete account", {}, "danger")}</div>`, [], true);
}

// ---- what it changes --------------------------------------------------------

const BACK = `<p><a href="/account">Back to your account</a></p>`;

async function change(req: Request, hub: HubCore, me: Browser, secret: string, p: URLSearchParams, s: Settings): Promise<Response> {
  const action = p.get("action") ?? "";
  const id = p.get("id") ?? "";
  /** Says what will happen, and asks. True once the person has agreed. */
  const sure = p.get("sure") === "yes";
  const ask = (title: string, what: string, label: string, fields = "") => page(200, title, `${what}
    <form method="post" action="/account">${hidden({ secret, id, sure: "yes" })}${fields}<button class="danger" name="action" value="${action}">${label}</button></form><p><a href="/account">Cancel</a></p>`, [], true);
  const gone = () => { throw new Refusal("That doesn't exist any more. Go back and reload the page.", 404); };

  if (action === "create-key") {
    const name = (p.get("name") ?? "").trim();
    const days = p.get("days") ? Number(p.get("days")) : null;
    if (!name || name.length > 60 || /\p{C}/u.test(name)) throw new Refusal("Give the key a name of up to 60 characters, without invisible ones.");
    const once = p.get("form") ?? "";
    if (!/^[0-9a-f]{32}$/.test(once) || (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650))) throw new Refusal("Something is wrong with this form. Go back and reload the page.");
    const r = await hub.createKey(me, { form: once, name, days });
    if (!r.ok) throw new Refusal(r.error, 409);
    return page(200, "Your new key", `<p>Copy the key <b>${esc(name)}</b> now. It isn't shown again.</p><code class="key">${r.token}</code>
      <p class="soft">Keep it like a password.${days === null ? " It works until you revoke it." : ` It works until ${day(Date.now() + days * DAY)}.`}</p>${BACK}`, [], true);
  }
  if (action === "revoke-key") {
    const key = hub.listKeys(me.account).find((k) => k.id === id) ?? gone();
    if (!sure) return ask("Revoke this key?", `<p>Whatever uses <b><bdi>${esc(key.name)}</bdi></b> is cut off at once, also while it waits for a message. Triggers that were set with this key end too. This can't be undone.</p>`, "Revoke key");
    hub.revokeKey(me.account, id);
    return redirect("/account");
  }
  if (action === "disconnect-app") {
    const app = hub.listApps(me.account).find((a) => a.id === id) ?? gone();
    if (!sure) return ask("Disconnect this app?", `<p><b>${esc(app.client_name)}</b>, connected ${exact(app.created_at)}, is cut off at once, also while it waits for a message. Its sessions stay in the list. To use the hub again, it has to sign in again.</p>`, "Disconnect");
    hub.disconnectApp(me.account, id);
    return redirect("/account");
  }
  if (action === "remove-session") {
    const session = hub.listSessions(me.account).find((a) => a.address === id) ?? gone();
    if (!sure) return ask("Remove this session?", `<p><b>${esc(id)}</b> can't be written to any more, and stops waiting for messages.</p>
      <ul><li>Messages it hasn't read yet are never delivered.</li>
      <li>Its conversations stay for the others in them, and for your other sessions, until the messages are 30 days old.</li>
      ${session.has_trigger ? "<li>The trigger that starts new sessions for it is deleted. To have it again, somebody has to set it up again.</li>" : ""}
      <li>The session itself isn't stopped. While its app is connected or its key works, it can register a new address.</li></ul>`, "Remove session");
    hub.removeSession(me.account, id);
    return redirect("/account");
  }
  const out = cookies(s).set("session", "", 0);
  if (action === "sign-out") {
    await hub.endBrowser(cookies(s).get(req, "session")!);
    return redirect("/account", [out]);
  }
  if (action === "sign-out-everywhere") {
    const keys = hub.listKeys(me.account);
    if (!sure) return ask("Sign out everywhere?", `<p>This page is signed out in every browser, and all ${hub.listApps(me.account).length} connected apps are cut off at once.</p>
      ${keys.length ? `<p>Your API keys keep working unless you revoke them too. Do that if you don't know every one of these:</p>
      <ul>${keys.map((k) => `<li><bdi>${esc(k.name)}</bdi>, ${k.created_at === null ? "unknown date" : `created ${exact(k.created_at)}`}</li>`).join("")}</ul>` : ""}
      <p class="soft">You stay signed in at GitHub. On a shared computer, sign out there too.</p>`, "Sign out everywhere",
      keys.length ? `<p><label><input type="checkbox" name="keys" value="yes"> Revoke all my API keys too</label></p>` : "");
    hub.signOutEverywhere(me.account, p.get("keys") === "yes");
    return redirect("/account", [out]);
  }
  if (action === "delete-account") {
    if (!sure) return ask("Delete your account?", `<p class="bad"><b>This can't be undone.</b></p>
      <ul><li>All your keys, connected apps and sessions end at once.</li>
      <li>Every conversation you took part in is deleted, for the others in it too.</li>
      <li>You can't sign in again unless the hub's owner allows you again.</li></ul>`, "Delete account",
      `<p><label>To confirm, type the name of your account, ${esc(me.account)} <input name="name" required autocomplete="off" autocapitalize="off"></label></p>`);
    if (p.get("name")?.trim() !== me.account) throw new Refusal("That isn't the name of your account. Nothing was deleted.");
    hub.removeAccount(me.account);
    return page(200, "Your account is deleted", "<p>You can close this page.</p>", [out]);
  }
  throw new Refusal("The hub doesn't know this action.");
}
