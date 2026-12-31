// The hub's page: Sessions and Settings, for people who sign in with GitHub and for the hub's owner, who sees more. A GET shows, a
// POST changes. The reasons are in docs/page.md.
import { z } from "zod";
import { checkAdminToken, weakAdminToken } from "./admin.ts";
import { hmac, randomHex } from "./crypto.ts";
import type { Browser, Config, HubCore, Session } from "./hub.ts";
import { type Settings, toGithub } from "./login.ts";
import { ADMIN_TOKEN_MISSING, ago, button, checkFormSecret, cookies, copy, esc, exact, form, front, hidden, KEY_HEAD, keyCells, limited, localhost, newKeyFields, page, readNewKey, redirect, Refusal, refused, say, table, time, worksUntil } from "./pages.ts";

const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HOURS = 8;

/** Who looks at the page. "account" is the only one that a person can see and change; the owner has none and sees all. */
type Viewer = ({ account: null; owner: { hash: string; admin: string } } | { account: string; person: Browser }) & { secret: string };

export async function handlePage(req: Request, url: URL, hub: HubCore, c: Config, login: Settings | null, from: string): Promise<Response | undefined> {
  if (!["/", "/settings", "/owner", "/account"].includes(url.pathname) || (req.method !== "GET" && req.method !== "POST")) return;
  // Where the two pages were until 0.4. A form that was still open there changes nothing.
  if (url.pathname === "/owner" || url.pathname === "/account") return redirect("/");
  try {
    const insecure = needsHttps(req, url, c);
    if (insecure) return insecure;
    const noOwner = weakAdminToken(c.ADMIN_TOKEN);
    if (noOwner && !login) return page(503, "The hub isn't ready", ADMIN_TOKEN_MISSING);
    const s = { origin: login?.origin ?? (c.PUBLIC_URL && URL.canParse(c.PUBLIC_URL) ? new URL(c.PUBLIC_URL).origin : url.origin) };
    const jar = cookies(s);
    const p = req.method === "POST" ? await form(req) : null;
    // Who it is gets read after the body, which can take a while to arrive.
    const token = { owner: jar.get(req, "owner") ?? "", session: jar.get(req, "session") ?? "" };
    // A new admin token ends every session that was opened with the old one.
    const admin = noOwner ? "" : await hmac(c.ADMIN_TOKEN!.trim(), "owner session");
    // Other sites can send a form with the cookie, but can't read the cookie to compute "secret".
    const see = async (): Promise<Viewer | null> => {
      const secrets = [await hmac(token.owner || "none", "owner form"), await hmac(token.session || "none", "account form")];
      const hash = noOwner ? null : await hub.owner(token.owner, admin);
      if (hash) return { account: null, owner: { hash, admin }, secret: secrets[0] };
      const person = login && await hub.browser(token.session);
      return person ? { account: person.account, person, secret: secrets[1] } : null;
    };
    const me = await see();
    if (!me) {
      const action = p?.get("action");
      if (action === "github" && login) {
        checkFormSecret(req, p, s);
        return (await toGithub(req, null, login))!;
      }
      if (action !== "owner" || noOwner) return await front(req, s, login !== null, !noOwner, req.method === "POST" ? 403 : 200);
      checkFormSecret(req, p, s);
      const wrong = await prove(p.get("token"), c, from);
      if (wrong) return await front(req, s, login !== null, true, wrong.status, wrong.message);
      return redirect("/", [jar.set("owner", await hub.startOwner(admin, Number(c.BROWSER_TTL_MS ?? HOURS * 3_600_000)), HOURS * 3600, "Strict")]);
    }
    if (req.method === "GET") return await (url.pathname === "/" ? showSessions : showSettings)(hub, me, s.origin, login);
    if (p?.get("action") === "github" || p?.get("action") === "owner") return redirect("/");
    if (p?.get("secret") !== me.secret || new Set(p.keys()).size !== [...p.keys()].length) throw new Refusal("This page has expired. Go back, reload it and try again.", 403);
    if (p.get("action") === "sign-out") {
      // Both ways of being signed in, so that signing out never shows somebody else's view.
      await Promise.all([hub.endOwner(token.owner), hub.endBrowser(token.session)]);
      return redirect("/", [jar.set("owner", "", 0, "Strict"), jar.set("session", "", 0)]);
    }
    return await change(hub, me, p, c, login, from, s.origin, jar.set("session", "", 0));
  } catch (e) { return refused(e, [], url.pathname); }
}

/**
 * Over plain http anybody on the way could read the admin token. The hub itself never speaks https: a proxy in front of it does, and
 * says so with X-Forwarded-Proto, or the owner says so with PUBLIC_URL.
 */
function needsHttps(req: Request, url: URL, c: Config): Promise<Response> | null {
  const proto = req.headers.get("x-forwarded-proto");
  const proxied = proto !== null || req.headers.has("x-forwarded-for") || req.headers.has("x-forwarded-host");
  const known = c.PUBLIC_URL?.startsWith("https:") && URL.canParse(c.PUBLIC_URL) ? new URL(c.PUBLIC_URL) : null;
  if (url.protocol === "https:" || (localhost(url) && !proxied) || (known && proto !== "http" && (proxied || url.host === known.host))) return null;
  const there = `https://${known?.host ?? url.host}/`;
  return page(403, "This page needs https", `<p>Your admin token could be read on the way otherwise. Open <a href="${esc(there)}">${esc(there)}</a>.</p>
    <p class="soft">Are you there already? Then the proxy in front of the hub doesn't tell it. Give the hub the setting PUBLIC_URL, such as https://hub.example.com, or let the proxy send X-Forwarded-Proto and the original Host.</p>`);
}

/** What is wrong with this admin token, or null. */
async function prove(token: string | null, c: Config, from: string): Promise<Refusal | null> {
  const answer = await checkAdminToken(token ?? "", c, from);
  return answer === "wait" ? new Refusal("Too many wrong attempts. Try again in 10 minutes.", 429)
    : answer === "wrong" ? new Refusal("That isn't the admin token. Try again.", 403) : null;
}

// ---- Sessions ---------------------------------------------------------------

/** Documented at https://claude.com/docs/connectors/building/directory-vs-custom: it fills in the form, and the person confirms. */
const claudeLink = (origin: string) => `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=a2acloud&connectorUrl=${encodeURIComponent(`${origin}/mcp`)}`;
const connect = (origin: string, main = true) => `<a class="button${main ? " main" : ""}" href="${esc(claudeLink(origin))}" target="_blank" rel="noreferrer">Connect Claude</a>`;
const local = (origin: string) => localhost(new URL(origin));
const unreachable = (origin: string) => local(origin) ? `<p class="bad">This address only works on this computer. Claude on the web and in the cloud can't reach it.</p>` : "";
const command = (origin: string, key?: string) => `claude mcp add --transport http --scope user a2acloud ${origin}/mcp${key ? ` --header "Authorization: Bearer ${key}"` : ""}`;
const joinAs = (name: string) => say(`Join a2acloud as ${name} and keep listening.`, `Join a2acloud as <b>${name}</b> and keep listening.`);

const post = (me: Viewer, body: string) => `<form method="post" action="/settings">${hidden({ secret: me.secret })}${body}</form>`;
const act = (me: Viewer, action: string, label: string, more: Record<string, string> = {}, kind = "", about = "") => button("/settings", me.secret, action, label, more, kind, about);

function showSessions(hub: HubCore, me: Viewer, origin: string, login: Settings | null) {
  const sessions = hub.sessions(me.account ?? undefined);
  if (!sessions.length) return start(hub, me, origin, login);
  // If all belong to one account, a name alone is enough in every one of them.
  const several = severalAccounts(sessions);
  const nameOf = (a: Session) => (several ? a.address : a.name);
  const remove = (a: Session) => act(me, "remove-session", "Remove", { account: a.account, id: a.address }, "quiet", nameOf(a));
  const about = (a: Session) => `<span class="name">${esc(nameOf(a))}</span> <bdi class="soft">${esc(a.about)}</bdi>`;
  const rows = (list: Session[]) => `<ul class="list">${list.map((a) => `<li><div>${about(a)}<div class="state"><span class="dot${a.listening ? " on" : ""}"></span>${esc(a.text)}</div></div>
    <div class="do">${copy(`Ask ${nameOf(a)} on a2acloud to `, "Copy request", `for ${nameOf(a)}`)}${remove(a)}</div></li>`).join("")}</ul>`;
  const listening = sessions.filter((a) => a.listening), older = sessions.filter((a) => a.older), needs = sessions.filter((a) => !a.listening && !a.older);
  const waiting = older.reduce((n, a) => n + a.waiting, 0);
  return page(200, "Sessions", `<div class="live"></div>
    <p class="soft">To give one of them a task, say in a different session: <b>Ask <i>name</i> on a2acloud to …</b>${several ? " Names start with the account they belong to." : ""}</p>
    ${listening.length ? `<h2>Listening</h2><p class="soft">They answer by themselves, also when you are away.</p>${rows(listening)}` : ""}
    ${needs.length ? `<h2>Needs you</h2><p class="soft">They read messages only when you open them and say: <b>check a2acloud</b>. Add <b>and keep listening</b>, and they answer by themselves again, if their app can do that.</p>${rows(needs)}` : ""}
    ${older.length ? `<details><summary>${older.length} older session${older.length === 1 ? "" : "s"}${waiting ? `, with ${waiting} unread message${waiting === 1 ? "" : "s"}` : ""}</summary>
      <p class="soft">Not seen for more than a day. Deleted 7 days after they were last seen. A new session that joins with the same name takes over its messages.</p>
      <ul class="list">${older.map((a) => `<li><div>${about(a)}<div class="state">Last seen ${ago(a.last_seen)}${a.waiting ? `, ${esc(a.text)}` : ""}</div></div><div class="do">${remove(a)}</div></li>`).join("")}</ul></details>` : ""}
    <h2>Add a session</h2><p>Say this in any session of an app that is connected to this hub, with a name you like:</p>${joinAs(freeName(sessions))}<p class="soft">Not connected yet? See <a href="/settings">Settings</a>.</p>`, [], "sessions");
}
const severalAccounts = (sessions: Session[]) => new Set(sessions.map((s) => s.account)).size > 1;
const freeName = (sessions: Session[]) => ["tester", "helper", "planner", "writer"].find((n) => !sessions.some((s) => s.name === n)) ?? "tester";

function start(hub: HubCore, me: Viewer, origin: string, login: Settings | null) {
  const accounts = me.account === null ? hub.listAccounts() : [];
  const keys = accounts.some((a) => a.keys > 0);
  const first = me.account !== null ? `<p class="soft">This opens Claude with the address filled in. Then sign in with GitHub.</p><p class="row">${connect(origin)}</p>${unreachable(origin)}
      <details><summary>Claude Code or another app</summary><p>In Claude Code, run this, then type <b>/mcp</b> to sign in:</p>${say(command(origin), undefined, true, "command")}<p>For other apps, the address is:</p>${say(`${origin}/mcp`, undefined, true, "address")}</details>`
    : keys ? `<p>There is a key already, but no session has joined. Give the key and this address to Claude, if you haven't yet:</p>${say(`${origin}/mcp`, undefined, true, "address")}
      <p class="soft">Lost the key? <a href="/settings#keys">Create another one</a>, and revoke the old one.</p>`
    : `<p class="soft">Claude needs a key for this hub. The next page shows it, and where it goes.</p>
      <div class="row">${act(me, "create-key", "Create a key", { form: randomHex(16), account: accounts.length === 1 ? accounts[0].name : "me", name: "Claude", days: "90" }, "main")}</div>
      ${login ? `<p class="soft">Or let yourself in with GitHub in <a href="/settings#github">Settings</a>.</p>` : ""}`;
  return page(200, "Connect your first two sessions", `<ol class="steps live"><li><b>Connect Claude once.</b>${first}</li>
    <li><b>In one session, say:</b>${joinAs("reviewer")}</li>
    <li><b>In another session, say:</b>${say("Ask reviewer on a2acloud to check my plan.", "Ask <b>reviewer</b> on a2acloud to check my plan.")}</li></ol>
    <p class="soft">Come back to this page to see each session that has joined.</p>`, [], "sessions");
}

// ---- Settings ---------------------------------------------------------------

const accountField = (value = "") => `<label>Account <input name="account" required maxlength="40" pattern="[a-z0-9][a-z0-9\\-]*" title="Lowercase letters, digits and hyphens" autocapitalize="off" autocomplete="off" list="accounts"${value && ` value="${esc(value)}"`}></label>`;

function showSettings(hub: HubCore, me: Viewer, origin: string, login: Settings | null) {
  const owner = me.account === null;
  const accounts = owner ? hub.listAccounts() : [];
  const of = <T,>(list: (name: string) => T[]) => (owner ? accounts.map((a) => a.name) : [me.account]).flatMap((name) => list(name).map((x) => ({ ...x, account: name })));
  const keys = of((n) => hub.listKeys(n));
  const apps = of((n) => hub.listApps(n));
  /** Whose it is matters only to the owner. */
  const whose = (account: string) => (owner ? [esc(account)] : []);
  const head = owner ? ["Account"] : [];
  const in_ = (account: string) => (owner ? ` of ${account}` : "");
  return page(200, "Settings", `
    <p class="soft">${owner ? `You are signed in as the owner of this hub, for ${HOURS} hours at most.` : `You are <b>${esc(me.account)}</b> on this hub. Whoever runs it can read the messages on it.`}</p>
    <h2>Connect an app</h2>
    ${owner ? `<p>Create a key below. The next page shows where it goes.${login ? ` People you <a href="#github">let in with GitHub</a> need no key.` : ""} The hub's address is:</p>${say(`${origin}/mcp`, undefined, true, "address")}`
      : `<p>In claude.ai, this opens the form with the address filled in. Then sign in with GitHub.</p><p class="row">${connect(origin, false)}</p>
      <p>In Claude Code, run this, then type <b>/mcp</b> to sign in:</p>${say(command(origin), undefined, true, "command")}
      <p>For other apps, the address is:</p>${say(`${origin}/mcp`, undefined, true, "address")}`}${unreachable(origin)}
    <h2 id="keys">API keys</h2>
    <p class="soft">${owner ? "Whoever has a key can read and send the messages of its account." : "For scripts and apps that can't sign in. Whoever has a key can read and send your messages."}</p>
    ${keys.length ? table([...head, ...KEY_HEAD], keys.map((k) => [...whose(k.account), ...keyCells(k),
      act(me, "revoke-key", "Revoke", { account: k.account, id: k.id }, "", `${k.name}${in_(k.account)}`)])) : "<p>There are no keys yet.</p>"}
    <h3>Create a key</h3>
    ${owner ? `<p class="soft">A new account name creates the account. Use one for yourself, and one for each other person. It has lowercase letters, digits and hyphens.</p>` : ""}
    ${post(me, `${owner ? accountField(accounts.length === 0 ? "me" : accounts.length === 1 ? accounts[0].name : "") : ""}${newKeyFields()}
      ${owner ? `<datalist id="accounts">${accounts.map((a) => `<option value="${esc(a.name)}">`).join("")}</datalist>` : ""}`)}
    ${apps.length || login ? `<h2>Connected apps</h2>
    <p class="soft">Each time ${owner ? "somebody connects" : "you connect"} an app by signing in with GitHub, on any device, it is listed here.</p>
    ${apps.length ? table([...head, "App", "Connected", "Last used"], apps.map((a) => [...whose(a.account),
      `${esc(a.client_name)} <span class="soft">${esc(new URL(a.client_id).host)}</span>`, time(a.created_at, exact(a.created_at)), ago(a.used_at),
      act(me, "disconnect-app", "Disconnect", { account: a.account, id: a.id }, "", `${a.client_name}${in_(a.account)}, connected ${exact(a.created_at)}`)])) : "<p>No app is connected.</p>"}` : ""}
    ${owner ? people(me, accounts, login) : `<h2>Account</h2>
    <p>You sign in as GitHub user <b>${esc(me.person.github_login)}</b>, number ${me.person.github_id}.</p>
    <div class="row">${act(me, "sign-out", "Sign out here")}${act(me, "sign-out-everywhere", "Sign out everywhere")}${act(me, "delete-account", "Delete account")}</div>
    <p class="soft">Is this your hub? Sign out, then sign in with the admin token to manage all of it.</p>`}`, [], "settings");
}

function people(me: Viewer, accounts: ReturnType<HubCore["listAccounts"]>, login: Settings | null) {
  return `<h2>People</h2>
    <p class="soft">Everybody with an account here can see and write to all sessions on this hub.</p>
    ${accounts.length ? table(["Account", "GitHub user", "Last used"], accounts.map((a) => [
      esc(a.name), a.github === null ? "none" : esc(a.github), a.last_used ?? "never",
      `<div class="row">${a.github === null ? "" : act(me, "disallow", "End GitHub access", { account: a.name }, "", `of ${a.name}`)}${act(me, "delete-account", "Delete", { account: a.name }, "", a.name)}</div>`,
    ])) : "<p>There are no accounts yet. The first key creates one.</p>"}
    <h2 id="github">Let someone in with GitHub</h2>
    ${login ? `<p class="soft">They sign in with GitHub instead of a key.</p>
    ${post(me, `${accountField()}<label>GitHub username <input name="github" required maxlength="39" autocapitalize="off" autocomplete="off"></label>
      <button name="action" value="look-up">Look up</button>`)}` : `<p class="soft">This is optional and not set up. <a href="https://github.com/dat-2k2/a2acloud/blob/main/docs/login.md#what-the-owner-has-to-do" target="_blank" rel="noreferrer">How to set it up</a>. You can also create a key for an account of their own and give it to them.</p>`}
    <h2>Owner</h2>
    <p class="soft">Changing the hub's ADMIN_TOKEN signs you out in every browser.</p>
    <div class="row">${act(me, "sign-out", "Sign out")}</div>`;
}

// ---- what it changes --------------------------------------------------------

const BACK = `<p><a href="/settings">Back to Settings</a></p>`;
const GithubUser = z.object({ id: z.number().int().positive(), login: z.string().min(1).max(100), type: z.string().default("User") });

async function change(hub: HubCore, me: Viewer, p: URLSearchParams, c: Config, login: Settings | null, from: string, origin: string, signedOut: string): Promise<Response> {
  const action = p.get("action") ?? "";
  // A person's account comes from their session, whatever the form says. Everything below goes through it.
  const account = me.account ?? (p.get("account") ?? "").trim();
  const id = p.get("id") ?? "";
  const sure = p.get("sure") === "yes";
  if (!ACCOUNT.test(account)) throw new Refusal("The name of an account has up to 40 lowercase letters, digits and hyphens.");
  const back = action === "remove-session" ? "/" : "/settings";
  const done = (title: string, body: string, status = 200) => page(status, title, body, [], back === "/" ? "sessions" : "settings");
  /** Says what will happen, and asks. */
  const ask = (title: string, what: string, label: string, fields = "", status = 200) => done(title, `${what}
    ${post(me, `${hidden({ account, id, sure: "yes" })}${fields}<div class="row"><button class="main" name="action" value="${action}">${label}</button><a class="button" href="${back}">Cancel</a></div>`)}`, status);
  const gone = () => { throw new Refusal("That doesn't exist any more. Go back and reload the page.", 404); };
  const of = me.account === null ? ` of <b>${esc(account)}</b>` : "";

  if (action === "create-key") {
    const asked = readNewKey(p);
    const r = me.account === null ? await hub.createKeyAsOwner(me.owner, { ...asked, account }) : await hub.createKey(me.person, asked);
    if (!r.ok) throw new Refusal(r.error, 409);
    const code = `<h2>${local(origin) ? "Connect" : "Or connect"} Claude Code on a computer</h2><p>Run this:</p>${say(command(origin, r.token), undefined, true, "command")}`;
    const web = `<h2>Connect Claude on the web, on a phone or in the cloud</h2>${local(origin) ? unreachable(origin) : `<ol class="steps"><li><p>This opens Claude with the address filled in:</p><p class="row">${connect(origin)}</p>
        <p>If the form is empty, name it <b>a2acloud</b> and enter this address:</p>${say(`${origin}/mcp`, undefined, true, "address")}</li>
        <li>For the sign-in, choose <b>API key</b> and paste the key alone. Under <b>Send as</b>, choose <b>Authorization: Bearer</b>.</li>
        <li>No such choice? Add a request header <b>authorization</b> with the value <b>Bearer</b>, a space, and the key.</li></ol>`}`;
    return done("The new key", `<p>Copy the key <b><bdi>${esc(asked.name)}</bdi></b>${of} now. It isn't shown again.</p>${say(r.token, undefined, true, "key")}
      <p class="soft">Keep it like a password. ${worksUntil(asked.days)}</p>
      ${me.account === null ? "<p>Is it for somebody else? Send them the key and the steps below privately. Whoever connects with it is that account.</p>" : ""}
      ${local(origin) ? code + web : web + code}
      <h2>Then let two sessions talk</h2><p>The page <b>Sessions</b> has the sentences to say.</p><p class="row"><a class="button" href="/">Go to Sessions</a></p>`);
  }
  if (action === "revoke-key") {
    const key = hub.listKeys(account).find((k) => k.id === id) ?? gone();
    if (!sure) return ask("Revoke this key?", `<p>Whatever uses <b><bdi>${esc(key.name)}</bdi></b>${of} is cut off at once, also while it waits for a message. If sessions are started by themselves with this key, that ends too. This can't be undone.</p>`, "Revoke key");
    hub.revokeKey(account, id);
    return redirect(back);
  }
  if (action === "disconnect-app") {
    const app = hub.listApps(account).find((a) => a.id === id) ?? gone();
    if (!sure) return ask("Disconnect this app?", `<p><b>${esc(app.client_name)}</b>${of}, connected ${exact(app.created_at)}, is cut off at once, also while it waits for a message. Its sessions stay in the list. ${
      me.account === null ? "The person can sign in with it again. To keep them out, end their GitHub access." : "To use the hub again, it has to sign in again."}</p>`, "Disconnect");
    hub.disconnectApp(account, id);
    return redirect(back);
  }
  if (action === "remove-session") {
    const session = hub.sessions(account).find((a) => a.address === id) ?? gone();
    // Another one can have taken over the name since the question was asked.
    const since = String(session.joined_at ?? "");
    if (sure && p.get("since") !== since) gone();
    if (!sure) return ask("Remove this session?", `<p><b>${esc(me.account === null && severalAccounts(hub.sessions()) ? id : session.name)}</b> can't be written to any more, and stops listening.</p>
      <ul><li>Messages it hasn't read yet are never delivered.</li>
      <li>Its conversations stay for the others in them until the messages are 30 days old.</li>
      ${hub.hasTrigger(id) ? "<li>The trigger that starts new sessions for it is deleted. To have it again, somebody has to set it up again.</li>" : ""}
      <li>The session itself isn't stopped. While its app is connected or its key works, it can join again.</li></ul>`, "Remove session", hidden({ since }));
    hub.removeSession(account, id);
    return redirect(back);
  }
  if (me.account !== null) return changeOwnAccount(hub, me, action, sure, p, ask, signedOut);
  return changeAsOwner(hub, me, account, action, sure, p, ask, gone, { c, login, from });
}

type Ask = (title: string, what: string, label: string, fields?: string, status?: number) => Promise<Response>;

/** What only the person themselves can do. */
async function changeOwnAccount(hub: HubCore, me: Viewer & { person: Browser }, action: string, sure: boolean, p: URLSearchParams, ask: Ask, signedOut: string): Promise<Response> {
  const { account } = me.person;
  if (action === "sign-out-everywhere") {
    const keys = hub.listKeys(account);
    if (!sure) return ask("Sign out everywhere?", `<p>This page is signed out in every browser, and all ${hub.listApps(account).length} connected apps are cut off at once.</p>
      ${keys.length ? `<p>Your API keys keep working unless you revoke them too. Do that if you don't know every one of these:</p>
      <ul>${keys.map((k) => `<li><bdi>${esc(k.name)}</bdi>, ${k.created_at === null ? "unknown date" : `created ${exact(k.created_at)}`}</li>`).join("")}</ul>` : ""}
      <p class="soft">You stay signed in at GitHub. On a shared computer, sign out there too.</p>`, "Sign out everywhere",
      keys.length ? `<p><label><input type="checkbox" name="keys" value="yes"> Revoke all my API keys too</label></p>` : "");
    hub.signOutEverywhere(account, p.get("keys") === "yes");
    return redirect("/", [signedOut]);
  }
  if (action === "delete-account") {
    const wrong = sure && p.get("name")?.trim() !== account;
    if (!sure || wrong) return ask("Delete your account?", `${wrong ? `<p class="bad" role="alert">That isn't the name of your account. Nothing was deleted.</p>` : ""}<p><b>This can't be undone.</b></p>
      <ul><li>All your keys, connected apps and sessions end at once.</li>
      <li>Every conversation you took part in is deleted, for the others in it too.</li>
      <li>You can't sign in again unless the hub's owner allows you again.</li></ul>`, "Delete account",
      `<p><label>To confirm, type the name of your account, ${esc(account)} <input name="name" required autofocus autocomplete="off" autocapitalize="off"></label></p>`, wrong ? 400 : 200);
    hub.removeAccount(account);
    return page(200, "Your account is deleted", "<p>You can close this page.</p>", [signedOut]);
  }
  throw new Refusal("The hub doesn't know this action.");
}

/** What only the hub's owner can do. */
async function changeAsOwner(hub: HubCore, me: Viewer, account: string, action: string, sure: boolean, p: URLSearchParams, ask: Ask, gone: () => never,
  { c, login, from }: { c: Config; login: Settings | null; from: string }): Promise<Response> {
  const known = () => hub.listAccounts().find((a) => a.name === account) ?? gone();
  if (action === "disallow") {
    const a = known();
    if (!sure) return ask("End this GitHub access?", `<p><b>${esc(a.github ?? "Nobody")}</b> can't sign in as <b>${esc(account)}</b> any more. Their apps, and the keys they made themselves, are cut off at once. Keys that you made keep working until you revoke them.</p>`, "End access");
    hub.disallowGithub(account);
    return redirect("/settings");
  }
  if (action === "look-up" || action === "allow") {
    if (!login) throw new Refusal("Signing in with GitHub isn't set up on this hub.");
    if (action === "allow") {
      const user = GithubUser.safeParse({ id: Number(p.get("github_id")), login: p.get("github") });
      if (!user.success) throw new Refusal("Something is wrong with this form. Go back and reload the page.");
      const r = hub.allowGithub(account, user.data.id, user.data.login);
      if (!r.ok) throw new Refusal(r.error.replace('Use "disallow" first.', "End that access first."), 409);
      return page(200, "They can sign in now", `<p><b>${esc(user.data.login)}</b> can sign in as <b>${esc(account)}</b>. Send them this address. It shows them how to connect Claude:</p>${say(`${login.origin}/`, undefined, true)}${BACK}`, [], "settings");
    }
    const user = await lookUp((p.get("github") ?? "").trim().replace(/^@/, ""), login);
    const exists = hub.listAccounts().some((a) => a.name === account);
    return page(200, "Is this the right person?", `<p>GitHub user <b><a href="https://github.com/${esc(user.login)}" target="_blank" rel="noreferrer">${esc(user.login)}</a></b>, number ${user.id}. Open the profile and check.</p>
      <p>${exists ? `They get the existing account <b>${esc(account)}</b>, with its sessions and messages.` : `They get a new account, <b>${esc(account)}</b>.`} They can see and write to every session on this hub, and wake the ones that listen.</p>
      ${post(me, `${hidden({ account, github: user.login, github_id: String(user.id) })}<div class="row"><button class="main" name="action" value="allow">Let them in</button><a class="button" href="/settings">Cancel</a></div>`)}`, [], "settings");
  }
  if (action === "delete-account") {
    known();
    const wrong = sure ? await prove(p.get("token"), c, from) : null;
    if (!sure || wrong) return ask(`Delete the account ${esc(account)}?`, `${wrong ? `<p class="bad" role="alert">${wrong.message} Nothing was deleted.</p>` : ""}<p><b>This can't be undone.</b></p>
      <ul><li>All its keys, connected apps and sessions end at once.</li><li>Every conversation it took part in is deleted, for the others in it too.</li></ul>`, "Delete account",
      `<p><label>To confirm, enter the admin token <input type="password" name="token" required autofocus autocomplete="current-password"></label></p>`, wrong?.status);
    hub.removeAccount(account);
    return redirect("/settings");
  }
  throw new Refusal("The hub doesn't know this action.");
}

/** Asked with the hub's own GitHub app: without it, GitHub allows only 60 questions an hour for everybody on the same address. */
async function lookUp(name: string, login: Settings): Promise<z.infer<typeof GithubUser>> {
  if (!/^[a-z\d](?:[a-z\d_-]{0,38})$/i.test(name)) throw new Refusal("That isn't a GitHub username.");
  let status = 0;
  try {
    const res = await fetch(`${login.api}/users/${name}`, { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: {
      accept: "application/json", "user-agent": "a2acloud", authorization: `Basic ${btoa(`${login.id}:${login.secret}`)}` } });
    status = res.status;
    const user = GithubUser.parse(status === 200 ? JSON.parse(await limited(res.body, 256 * 1024) ?? "") : null);
    if (user.type === "User") return user;
  } catch {
    throw new Refusal(status === 404 ? `There is no GitHub user "${name}".` : "GitHub didn't answer. Try again in a moment.", status === 404 ? 404 : 502);
  }
  throw new Refusal(`"${name}" is an organization, not a person.`);
}
