// The page of the hub's owner, opened with the admin token. A GET shows, a POST changes. The reasons are in docs/owner-page.md.
import { z } from "zod";
import { hmac, randomHex, sha256 } from "./crypto.ts";
import type { Config, HubCore } from "./hub.ts";
import type { Settings } from "./login.ts";
import { ago, button, checkFormSecret, cookies, day, DAY, esc, exact, form, front, hidden, limited, limiter, localhost, page, REACHABLE, redirect, Refusal, refused, table, time } from "./pages.ts";

const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HOURS = 8;
const WRONG = 10; // attempts for each network in 10 minutes
const wrong = limiter();

/** The admin token can create accounts, so a guessable one opens the hub to anybody. */
export const weakAdminToken = (token: string | undefined) => (token?.trim().length ?? 0) < 32 || new Set(token).size < 10;

export async function handleOwner(req: Request, url: URL, hub: HubCore, c: Config, login: Settings | null, from: string): Promise<Response | undefined> {
  if (!(url.pathname === "/" && req.method === "GET") && !(url.pathname === "/owner" && (req.method === "GET" || req.method === "POST"))) return;
  try {
    const insecure = needsHttps(req, url, c);
    if (insecure) return insecure;
    if (weakAdminToken(c.ADMIN_TOKEN))
      return page(503, "The hub isn't ready", "<p>Its <b>ADMIN_TOKEN</b> is missing or too short. Set it to at least 32 random characters, for example the output of <code>openssl rand -hex 32</code>, and restart or deploy the hub.</p>");
    const s = { origin: login?.origin ?? (c.PUBLIC_URL && URL.canParse(c.PUBLIC_URL) ? new URL(c.PUBLIC_URL).origin : url.origin) };
    const p = req.method === "POST" ? await form(req) : null;
    // A new admin token ends every session that was opened with the old one.
    const admin = await hmac(c.ADMIN_TOKEN!.trim(), "owner session");
    // Read after the body, which can take a while to arrive.
    const token = cookies(s).get(req, "owner") ?? "";
    const me = await hub.owner(token, admin);
    if (url.pathname === "/") return redirect(login && !me ? "/account" : "/owner");
    if (!me) {
      if (p?.get("action") !== "sign-in") return front(req, s, login !== null, p ? 403 : 200);
      checkFormSecret(req, p, s);
      await prove(p.get("token"), c, from);
      return redirect("/owner", [cookies(s).set("owner", await hub.startOwner(admin, HOURS), HOURS * 3600, "Strict")]);
    }
    // Other sites can't read the cookie to compute this.
    const secret = await hmac(token, "owner form");
    if (!p) return req.method === "GET" ? show(hub, s.origin, login, secret) : refused(new Refusal("Something is wrong with this form."));
    if (p.get("action") === "sign-in") return redirect("/owner");
    if (p.get("secret") !== secret || new Set(p.keys()).size !== [...p.keys()].length) throw new Refusal("This page has expired. Go back, reload it and try again.", 403);
    if (p.get("action") === "sign-out") {
      await hub.endOwner(token);
      return redirect("/owner", [cookies(s).set("owner", "", 0, "Strict")]);
    }
    return await change(hub, { hash: me, admin }, secret, p, c, login, from, s.origin);
  } catch (e) { return refused(e, [], "/owner"); }
}

/**
 * Over plain http anybody on the way could read the token. The hub itself never speaks https: a proxy in front of it does, and
 * says so with X-Forwarded-Proto, or the owner says so with PUBLIC_URL.
 */
function needsHttps(req: Request, url: URL, c: Config): Promise<Response> | null {
  const proto = req.headers.get("x-forwarded-proto");
  const proxied = proto !== null || req.headers.has("x-forwarded-for") || req.headers.has("x-forwarded-host");
  const known = c.PUBLIC_URL?.startsWith("https:") && URL.canParse(c.PUBLIC_URL) ? new URL(c.PUBLIC_URL) : null;
  if (url.protocol === "https:" || (localhost(url) && !proxied) || (known && proto !== "http" && (proxied || url.host === known.host))) return null;
  const there = `https://${known?.host ?? url.host}/owner`;
  return page(403, "This page needs https", `<p>Your admin token could be read on the way otherwise. Open <a href="${esc(there)}">${esc(there)}</a>.</p>
    <p class="soft">Are you there already? Then the proxy in front of the hub doesn't tell it. Give the hub the setting PUBLIC_URL, such as https://hub.example.com, or let the proxy send X-Forwarded-Proto and the original Host.</p>`);
}


/** Is this the admin token? Comparing hashes keeps the time independent of the secret. */
async function prove(token: string | null, c: Config, from: string) {
  // Counted first, so that many at the same time don't get past the limit.
  if (wrong.add(from) > WRONG) throw new Refusal("Too many wrong attempts. Try again in 10 minutes.", 429);
  if ((await sha256(token?.trim() ?? "")) === (await sha256(c.ADMIN_TOKEN!.trim()))) return wrong.undo(from);
  throw new Refusal("That isn't the admin token. Go back and try again.", 403);
}

// ---- what it shows ----------------------------------------------------------

const to = (secret: string) => (action: string, label: string, more: Record<string, string> = {}, kind = "", about = "") => button("/owner", secret, action, label, more, kind, about);
const post = (secret: string, body: string) => `<form method="post" action="/owner">${hidden({ secret })}${body}</form>`;
const accountField = (list: string, value = "") => `<label>Account <input name="account" required maxlength="40" pattern="[a-z0-9][a-z0-9\\-]*" title="Lowercase letters, digits and hyphens" autocapitalize="off" autocomplete="off"${list && ` list="${list}"`}${value && ` value="${esc(value)}"`}></label>`;

const unreachable = (origin: string) => localhost(new URL(origin)) ? `<p class="bad">This address only works on this computer. Claude on the web and in the cloud can't reach it.</p>` : "";
const steps = (origin: string, key: string) => `<h2>Connect Claude on the web, on a phone or in the cloud</h2>
  <ol><li>Open <a href="https://claude.ai/customize/connectors" target="_blank" rel="noreferrer">claude.ai/customize/connectors</a> and add a custom connector.</li>
    <li>Name it <b>a2acloud</b> and enter this address:<code class="key">${esc(origin)}/mcp</code></li>
    <li>Choose <b>API key</b>, and send the key above as <b>Authorization: Bearer</b>.</li>
    <li>Tell Claude: "Register on a2acloud and tell me your address."</li></ol>${unreachable(origin)}
  <h2>Or connect Claude Code on a computer</h2>
  <code class="key">claude mcp add --transport http --scope user a2acloud ${esc(origin)}/mcp --header "Authorization: Bearer ${key}"</code>`;

function show(hub: HubCore, origin: string, login: Settings | null, secret: string) {
  const act = to(secret);
  const accounts = hub.listAccounts();
  const of = <T,>(list: (name: string) => T[]) => accounts.flatMap(({ name }) => list(name).map((x) => ({ ...x, account: name })));
  const keys = of((n) => hub.listKeys(n));
  const apps = of((n) => hub.listApps(n));
  const sessions = hub.listAgents("").map((a) => ({ ...a, account: a.address.split("/")[0] }));
  return page(200, "Your hub", `
    <p>You are signed in as the owner, for ${HOURS} hours at most.</p>
    <h2>Connect Claude</h2>
    <p>Create a key below. The next page then shows the steps.${login ? " Or let yourself in with GitHub at the end of this page, and sign in with GitHub instead of a key." : ""}</p>
    <p>The hub's address for Claude:</p><code class="key">${esc(origin)}/mcp</code>${unreachable(origin)}
    <h2>API keys</h2>
    <p class="soft">Whoever has a key can read and send the messages of its account.</p>
    ${keys.length ? table(["Account", "Name", "Created", "Last used", "Ends"], keys.map((k) => [
      esc(k.account), `<bdi>${esc(k.name)}</bdi>`, k.created_at === null ? "unknown" : time(k.created_at, day(k.created_at)), ago(k.last_used_at),
      k.expires_at === null ? "never" : k.expires_at <= Date.now() ? `<span class="bad">ended ${day(k.expires_at)}</span>` : time(k.expires_at, day(k.expires_at)),
      act("revoke-key", "Revoke", { account: k.account, id: k.id }, "", `${k.name} of ${k.account}`),
    ])) : "<p>There are no keys yet.</p>"}
    ${post(secret, `${hidden({ form: randomHex(16) })}${accountField("accounts", accounts.length === 0 ? "me" : accounts.length === 1 ? accounts[0].name : "")}
      <label>Name of the new key <input name="name" required maxlength="60" autocomplete="off"></label>
      <label>Ends <select name="days"><option value="30">in 30 days</option><option value="90" selected>in 90 days</option><option value="365">in a year</option><option value="">never</option></select></label>
      <button name="action" value="create-key">Create key</button>
      <datalist id="accounts">${accounts.map((a) => `<option value="${esc(a.name)}">`).join("")}</datalist>`)}
    <p class="soft">A new account name creates the account. Use one for yourself, and one for each other person.</p>
    ${accounts.length === 0 ? "" : `<h2>Sessions</h2>
    <p class="soft">Everyone on this hub can write to these. Names and descriptions come from the sessions themselves.</p>
    ${sessions.length ? table(["Address", "Description", "Last seen", "Reachable", "Direction"], sessions.map((a) => [
      esc(a.address), `<bdi>${esc(a.description)}</bdi>${a.client ? `<br><bdi class="soft">${esc(a.client)}</bdi>` : ""}`, ago(Date.parse(a.last_seen)), REACHABLE[a.reachable],
      a.direction === "one_way" ? "one-way" : a.direction ?? "unknown",
      act("remove-session", "Remove", { account: a.account, id: a.address }, "", a.address),
    ])) : "<p>No session has registered yet.</p>"}`}
    ${apps.length ? `<h2>Connected apps</h2>
    <p class="soft">Apps that people connected by signing in with GitHub.</p>${table(["Account", "App", "Connected", "Last used"], apps.map((a) => [
      esc(a.account), `${esc(a.client_name)} <span class="soft">${esc(new URL(a.client_id).host)}</span>`, time(a.created_at, exact(a.created_at)), ago(a.used_at),
      act("disconnect-app", "Disconnect", { account: a.account, id: a.id }, "", `${a.client_name} of ${a.account}, connected ${exact(a.created_at)}`),
    ]))}` : ""}
    ${accounts.length ? `<h2>Accounts</h2>${table(["Account", "GitHub user", "Last used"], accounts.map((a) => [
      esc(a.name), a.github === null ? "none" : esc(a.github), a.last_used ?? "never",
      `<div class="row end">${a.github === null ? "" : act("disallow", "End GitHub access", { account: a.name }, "", `of ${a.name}`)}${act("delete-account", "Delete", { account: a.name }, "danger", a.name)}</div>`,
    ]))}` : ""}
    <h2>Let someone in with GitHub</h2>
    ${login ? `<p class="soft">They sign in with GitHub instead of a key. Everyone you let in can see and write to all sessions on this hub.</p>
    ${post(secret, `${accountField("accounts")}
      <label>GitHub username <input name="github" required maxlength="39" autocapitalize="off" autocomplete="off"></label>
      <button name="action" value="look-up">Look up</button>`)}` : `<p class="soft">This is optional and not set up. <a href="https://github.com/dat-2k2/a2acloud#sign-in-with-github-optional" target="_blank" rel="noreferrer">How to set it up</a>. You can also create a key for an account of their own and give it to them.</p>`}
    <h2>Owner</h2>
    <p class="soft">Changing the hub's ADMIN_TOKEN signs you out in every browser.</p>
    <div class="row">${act("sign-out", "Sign out")}</div>`, [], true);
}

// ---- what it changes --------------------------------------------------------

const BACK = `<p><a href="/owner">Back to your hub</a></p>`;
const GithubUser = z.object({ id: z.number().int().positive(), login: z.string().min(1).max(100), type: z.string().default("User") });

async function change(hub: HubCore, me: { hash: string; admin: string }, secret: string, p: URLSearchParams, c: Config, login: Settings | null, from: string, origin: string): Promise<Response> {
  const action = p.get("action") ?? "";
  const account = (p.get("account") ?? "").trim();
  const id = p.get("id") ?? "";
  const sure = p.get("sure") === "yes";
  if (!ACCOUNT.test(account)) throw new Refusal("The name of an account has up to 40 lowercase letters, digits and hyphens.");
  /** Says what will happen, and asks. */
  const ask = (title: string, what: string, label: string, fields = "") => page(200, title, `${what}
    ${post(secret, `${hidden({ account, id, sure: "yes" })}${fields}<button class="danger" name="action" value="${action}">${label}</button>`)}<p><a href="/owner">Cancel</a></p>`, [], true);
  const gone = () => { throw new Refusal("That doesn't exist any more. Go back and reload the page.", 404); };
  const known = () => hub.listAccounts().find((a) => a.name === account) ?? gone();

  if (action === "create-key") {
    const name = (p.get("name") ?? "").trim();
    const days = p.get("days") ? Number(p.get("days")) : null;
    if (!name || name.length > 60 || /\p{C}/u.test(name)) throw new Refusal("Give the key a name of up to 60 characters, without invisible ones.");
    const once = p.get("form") ?? "";
    if (!/^[0-9a-f]{32}$/.test(once) || (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650))) throw new Refusal("Something is wrong with this form. Go back and reload the page.");
    const r = await hub.createKeyAsOwner(me, { form: once, account, name, days });
    if (!r.ok) throw new Refusal(r.error, 409);
    return page(200, "The new key", `<p>Copy the key <b>${esc(name)}</b> of <b>${esc(account)}</b> now. It isn't shown again.</p><code class="key">${r.token}</code>
      <p class="soft">Keep it like a password.${days === null ? " It works until it is revoked." : ` It works until ${day(Date.now() + days * DAY)}.`}</p>${steps(origin, r.token)}${BACK}`, [], true);
  }
  if (action === "revoke-key") {
    const key = hub.listKeys(account).find((k) => k.id === id) ?? gone();
    if (!sure) return ask("Revoke this key?", `<p>Whatever uses <b><bdi>${esc(key.name)}</bdi></b> of <b>${esc(account)}</b> is cut off at once, also while it waits for a message. Triggers that were set with this key end too. This can't be undone.</p>`, "Revoke key");
    hub.revokeKey(account, id);
    return redirect("/owner");
  }
  if (action === "remove-session") {
    if (!hub.listSessions(account).some((a) => a.address === id)) gone();
    if (!sure) return ask("Remove this session?", `<p><b>${esc(id)}</b> can't be written to any more, and stops waiting. Messages it hasn't read yet are never delivered. The session itself isn't stopped: while its key or app works, it can register a new address.</p>`, "Remove session");
    hub.removeSession(account, id);
    return redirect("/owner");
  }
  if (action === "disconnect-app") {
    const app = hub.listApps(account).find((a) => a.id === id) ?? gone();
    if (!sure) return ask("Disconnect this app?", `<p><b>${esc(app.client_name)}</b> of <b>${esc(account)}</b>, connected ${exact(app.created_at)}, is cut off at once. The person can sign in with it again. To keep them out, end their GitHub access.</p>`, "Disconnect");
    hub.disconnectApp(account, id);
    return redirect("/owner");
  }
  if (action === "disallow") {
    const a = known();
    if (!sure) return ask("End this GitHub access?", `<p><b>${esc(a.github ?? "Nobody")}</b> can't sign in as <b>${esc(account)}</b> any more. Their apps, and the keys they made themselves, are cut off at once. Keys that you made keep working until you revoke them.</p>`, "End access");
    hub.disallowGithub(account);
    return redirect("/owner");
  }
  if (action === "look-up" || action === "allow") {
    if (!login) throw new Refusal("Signing in with GitHub isn't set up on this hub.");
    if (action === "allow") {
      const user = GithubUser.safeParse({ id: Number(p.get("github_id")), login: p.get("github") });
      if (!user.success) throw new Refusal("Something is wrong with this form. Go back and reload the page.");
      const r = hub.allowGithub(account, user.data.id, user.data.login);
      if (!r.ok) throw new Refusal(r.error.replace('Use "disallow" first.', "End that access first."), 409);
      return page(200, "They can sign in now", `<p><b>${esc(user.data.login)}</b> can sign in as <b>${esc(account)}</b>. Send them this address:</p><code class="key">${esc(login.origin)}/mcp</code>
        <p>They add it to Claude as a custom connector and sign in with GitHub.</p>${BACK}`, [], true);
    }
    const user = await lookUp((p.get("github") ?? "").trim().replace(/^@/, ""), login);
    const exists = hub.listAccounts().some((a) => a.name === account);
    return page(200, "Is this the right person?", `<p>GitHub user <b><a href="https://github.com/${esc(user.login)}" target="_blank" rel="noreferrer">${esc(user.login)}</a></b>, number ${user.id}. Open the profile and check.</p>
      <p>${exists ? `They get the existing account <b>${esc(account)}</b>, with its sessions and messages.` : `They get a new account, <b>${esc(account)}</b>.`} They can see and write to every session on this hub, and wake the ones that wait.</p>
      ${post(secret, `${hidden({ account, github: user.login, github_id: String(user.id) })}<button class="main" name="action" value="allow">Let them in</button>`)}<p><a href="/owner">Cancel</a></p>`, [], true);
  }
  if (action === "delete-account") {
    known();
    if (!sure) return ask(`Delete the account ${esc(account)}?`, `<p class="bad"><b>This can't be undone.</b></p>
      <ul><li>All its keys, connected apps and sessions end at once.</li><li>Every conversation it took part in is deleted, for the others in it too.</li></ul>`, "Delete account",
      `<p><label>To confirm, enter the admin token <input type="password" name="token" required autocomplete="current-password"></label></p>`);
    await prove(p.get("token"), c, from);
    hub.removeAccount(account);
    return redirect("/owner");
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
