import { hmac, open, randomHex, seal, sha256 } from "./crypto.ts";

export const LIMITS = {
  body: 8_000, // chars; an inbox page of 5 stays readable in one tool result
  context: 40_000, // chars; fetched on demand with get_context
  inboxPage: 5,
  deliveryChars: 50_000, // of all messages that one listen returns, with their contexts. One message always fits
  offers: 3, // a session that listens again without confirming gets the same message this often at once, then after its lease
  threadMessages: 30, // these three stop agents that reply to each other forever, or one account flooding the rest
  sendsPerHour: 100, // per account
  unreadPerRecipient: 20, // per sending account
  addressesPerAccount: 100,
  wakeAttempts: 3,
  waitSeconds: 50, // Claude cloud sessions run with MCP_TOOL_TIMEOUT=60000
  signInsPerAccount: 50, // the least recently used one is dropped
  browsersPerAccount: 10, // the oldest one is signed out
  keysPerAccount: 20,
};

/** Settings, from the environment on a server and from vars and secrets on Cloudflare. */
export type Config = {
  ADMIN_TOKEN?: string;
  WAKE_KEY?: string; // 32 random bytes, base64. Only needed to start sessions through routines
  // Signing in with GitHub. All three, or none.
  PUBLIC_URL?: string; // where clients reach the hub, for example https://hub.example.com
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  LOGIN_CLIENTS?: string; // documents of the clients that may sign people in, separated by commas
  LOGIN_TRIES?: string; CLIENT_TTL_MS?: string; GITHUB_URL?: string; GITHUB_API_URL?: string; // tests replace these
  FIRE_URL_PREFIX?: string;
  ACCESS_TTL_MS?: string; CODE_TTL_MS?: string; SIGN_IN_TTL_MS?: string; BROWSER_TTL_MS?: string; REFRESH_GRACE_MS?: string;
  LEASE_MS?: string; WAKE_COOLDOWN_MS?: string; RETENTION_MS?: string; SESSION_TTL_MS?: string; QUIET_MS?: string; OLDER_MS?: string; GONE_MS?: string; // tests shorten these
};

/** What the hub needs from the place it runs in. Everything is synchronous, so code between two awaits runs undisturbed. */
export interface Host {
  sql: { exec<T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]): { toArray(): T[]; one(): T } };
  transaction<T>(run: () => T): T;
  /** Calls hub.tick() at this time, replacing the time set before. Null cancels it. */
  schedule(at: number | null): void | Promise<void>;
  /** True where requests get lost while the hub is off, so that silence right after a start means nothing. */
  offline?: boolean;
}
export type SqlValue = string | number | null | ArrayBuffer;

const FIRE_URL_PREFIX = "https://api.anthropic.com/v1/claude_code/routines/";

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };
const fail = (error: string) => ({ ok: false as const, error });

/**
 * A name that can send and receive, stored as "account/name". One session holds it at a time: the one that knows "code",
 * which join() gave it. Without a code it is an address from the old register tool ("account/name-k3f9"). A role that setWake
 * created is different: a new session is started for it while others may still be working, so they share it and need no code.
 */
type Agent = {
  address: string; account: string; description: string; last_seen: number;
  client: string | null; session_ref: string | null;
  fire_url: string | null; fire_token: string | null; fire_key: string | null;
  can_wake: number | null; // 1: its client can bring it back from idle, 0: it can't, null: not known yet
  wake_attempts: number; last_wake: number; blocked_until: number; wake_error: string | null;
  code: string | null; joined_at: number | null;
  last_call: number; // unlike last_seen, without the questions that clients ask by themselves
};
type Message = {
  id: number; thread_id: string; sender: string; recipient: string; body: string;
  context: string | null; created_at: number; leased_until: number; acked_at: number | null;
  offered: number; // how often it was handed out
};

/** A session's open listen call, polled by its client through MCP tasks/get. The old wait_for_message has IDs without "listen-". */
export type Wait = {
  id: string; address: string; created_at: number; updated_at: number; polled_at: number;
  status: "working" | "completed" | "cancelled"; result: string | null;
};

/** What a request proved with its token: whom it acts for, and what has to stay in place for that. */
export type Access = { account: string; key: string; signIn: null } | { account: string; key: null; signIn: string };
/** Somebody who is signed in on the page with GitHub. */
export type Browser = { account: string; hash: string; github_id: number; github_login: string };
export type ApiKey = { id: string; name: string; created_at: number | null; expires_at: number | null; last_used_at: number | null };

/**
 * One client, signed in for one account. Created together with the one-time code, which is then exchanged for tokens.
 * "previous" is the refresh token before the current one; see refresh().
 */
type SignIn = {
  id: string; account: string; client_id: string; client_name: string; redirect_uri: string; challenge: string; code_hash: string;
  refresh_hash: string | null; previous_hash: string | null; next_key: string | null; generation: number;
  rotated_at: number; confirmed: 0 | 1; created_at: number; used_at: number; expires_at: number;
};
export type Tokens = { access_token: string; refresh_token: string; expires_in: number };

export type Inbox = { messages: ReturnType<typeof view>[]; more: boolean };
/** What listen hands out. "as" is what the session has to call itself in its next call. */
export type Delivery = { as: string; messages: Delivered[]; more: boolean; role: boolean; replaced?: true };
export type Delivered = ReturnType<typeof view> & { subject: string; context: string | null; again: boolean; earlier: { from: string; body: string }[] };
/** What people and agents see of a session. */
export type Session = { address: string; account: string; name: string; about: string; last_seen: number; joined_at: number | null; listening: boolean; older: boolean; waiting: number; text: string };

const newKey = () => newToken("a2a_"); // the prefix lets secret scanners recognise a leaked key
const base64url = (b64: string) => b64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
async function newToken(prefix: string) {
  const token = prefix + randomHex(32);
  return { token, hash: await sha256(token) };
}

const suffix = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31]).join("");

/** What people call a session, made safe to write anywhere: "DB Reviewer" becomes "db-reviewer". Empty if nothing is left. */
export const nameOf = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/gi, "d").toLowerCase()
  .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const NAME = 30; // characters
/** Without the code that join gave, if somebody wrote it too. "reviewer #2" is a name. */
const withoutCode = (s: string) => s.trim().replace(/#[a-z2-9]{4}$/, "");
/** A name as this account says it: its own without the account. */
export const short = (account: string, address: string) => (address.startsWith(account + "/") ? address.slice(account.length + 1) : address);
const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** SQL: the address in this column belongs to the account bound to ?. Works after the session itself has expired. */
const owned = (column: string, param = "?") => `${column} GLOB ${param} || '/*'`;

const view = (m: Message) => ({
  message_id: m.id, thread_id: m.thread_id, from: m.sender, to: m.recipient, body: m.body,
  context_chars: m.context?.length ?? 0, sent_at: new Date(m.created_at).toISOString(),
});

/** One instance for everyone who shares the hub. It holds all rules; see server.ts and cloudflare.ts for where it runs. */
export class HubCore {
  private host: Host;
  private config: Config;
  private sql: Host["sql"];
  private leaseMs: number; // unacked messages are handed out again after this
  private cooldownMs: number; // 2 min = at most 30 fires/hour, the documented per-routine limit
  private retentionMs: number; // messages are deleted this long after they were sent
  private sessionTtlMs: number; // unused sessions and waits are dropped after this
  private quietMs: number; // a session that isn't listening keeps its name this long after its last call
  private olderMs: number; // silent sessions are folded away after this
  private goneMs: number; // clients ask at most 30 s apart, so three missed questions mean that the client is gone
  private listens = new Map<string, symbol>(); // address -> its newest listen call that holds the connection
  private polls = new Map<string, number>(); // wait -> when its client last asked
  private startedAt = Date.now();
  private noteMs: number; // how old a noted time may get
  private streams = new Set<{ access: Access; end: () => void }>();
  private waiters = new Map<string, Set<() => void>>();
  private accessTtlMs: number;
  private codeTtlMs: number;
  private signInTtlMs: number; // since the last refresh. Longer than a wait, so an idle session stays signed in
  private browserTtlMs: number;
  private graceMs: number; // how long a refresh token gives the same successor again, for requests that crossed

  constructor(host: Host, config: Config) {
    this.host = host;
    this.config = config;
    this.sql = host.sql;
    this.leaseMs = Number(config.LEASE_MS ?? 10 * 60_000);
    this.cooldownMs = Number(config.WAKE_COOLDOWN_MS ?? 2 * 60_000);
    this.retentionMs = Number(config.RETENTION_MS ?? 30 * 24 * 3_600_000);
    this.sessionTtlMs = Number(config.SESSION_TTL_MS ?? 7 * 24 * 3_600_000); // Claude also stops polling a task after 7 days
    this.quietMs = Number(config.QUIET_MS ?? 30 * 60_000);
    this.olderMs = Number(config.OLDER_MS ?? 24 * 3_600_000);
    this.goneMs = Number(config.GONE_MS ?? 90_000);
    this.noteMs = Math.min(2 * 60_000, this.goneMs * 4 / 3, this.quietMs, this.sessionTtlMs / 10);
    this.accessTtlMs = Number(config.ACCESS_TTL_MS ?? 3_600_000);
    this.codeTtlMs = Number(config.CODE_TTL_MS ?? 5 * 60_000);
    this.signInTtlMs = Number(config.SIGN_IN_TTL_MS ?? 30 * 24 * 3_600_000);
    this.browserTtlMs = Number(config.BROWSER_TTL_MS ?? 8 * 3_600_000);
    this.graceMs = Number(config.REFRESH_GRACE_MS ?? 60_000);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS accounts (name TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER, expires_at INTEGER, last_used_at INTEGER, github_id INTEGER, github_login TEXT);
      CREATE TABLE IF NOT EXISTS sign_ins (
        id TEXT PRIMARY KEY, account TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL,
        redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL,
        code_hash TEXT NOT NULL UNIQUE, refresh_hash TEXT, previous_hash TEXT, next_key TEXT, generation INTEGER NOT NULL DEFAULT 0,
        rotated_at INTEGER NOT NULL DEFAULT 0, confirmed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, used_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS by_account ON sign_ins (account);
      CREATE TABLE IF NOT EXISTS access_tokens (hash TEXT PRIMARY KEY, sign_in TEXT NOT NULL, generation INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS by_sign_in ON access_tokens (sign_in);
      CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, account TEXT NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
        created_at INTEGER, expires_at INTEGER, last_used_at INTEGER,
        own INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS used_forms (id TEXT PRIMARY KEY, until INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS keys_by_account ON api_keys (account);
      CREATE TABLE IF NOT EXISTS browsers (hash TEXT PRIMARY KEY, account TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS owners (hash TEXT PRIMARY KEY, admin TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agents (
        address TEXT PRIMARY KEY, account TEXT NOT NULL, description TEXT NOT NULL, last_seen INTEGER NOT NULL,
        fire_url TEXT, fire_token TEXT, fire_key TEXT, wake_attempts INTEGER NOT NULL DEFAULT 0,
        last_wake INTEGER NOT NULL DEFAULT 0, blocked_until INTEGER NOT NULL DEFAULT 0, wake_error TEXT,
        client TEXT, session_ref TEXT, can_wake INTEGER, code TEXT, joined_at INTEGER, last_call INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS waits (
        id TEXT PRIMARY KEY, address TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        polled_at INTEGER NOT NULL, status TEXT NOT NULL, result TEXT);
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, subject TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
        body TEXT NOT NULL, context TEXT, created_at INTEGER NOT NULL,
        leased_until INTEGER NOT NULL DEFAULT 0, acked_at INTEGER, offered INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS waits_by_address ON waits (address);
      CREATE INDEX IF NOT EXISTS inbox ON messages (recipient, acked_at, id);
      CREATE INDEX IF NOT EXISTS by_thread ON messages (thread_id, id);
      CREATE INDEX IF NOT EXISTS by_time ON messages (created_at);
    `);
    // Databases created by earlier versions lack these columns.
    for (const [table, columns] of Object.entries({ agents: ["client TEXT", "session_ref TEXT", "fire_key TEXT", "can_wake INTEGER", "code TEXT", "joined_at INTEGER", "last_call INTEGER NOT NULL DEFAULT 0"], messages: ["offered INTEGER NOT NULL DEFAULT 0"], sign_ins: ["client_name TEXT NOT NULL DEFAULT 'unknown'", "created_at INTEGER NOT NULL DEFAULT 0"], accounts: ["created_at INTEGER", "expires_at INTEGER", "last_used_at INTEGER", "github_id INTEGER", "github_login TEXT"] })) {
      const known = this.sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((c) => c.name);
      for (const c of columns) if (!known.includes(c.split(" ")[0])) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${c}`);
    }
    this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS by_github ON accounts (github_id)");
    // Those versions had one token for each account. It becomes the account's only key: if there are others, such a version
    // ran in between and gave out a new token, which was meant to end what came before.
    this.host.transaction(() => {
      for (const a of this.sql.exec<{ name: string; token_hash: string; created_at: number | null; expires_at: number | null; last_used_at: number | null }>(
        "SELECT * FROM accounts WHERE token_hash <> 'none:' || name").toArray()) {
        this.sql.exec("DELETE FROM api_keys WHERE account = ?", a.name);
        this.sql.exec("DELETE FROM browsers WHERE account = ?", a.name);
        const id = randomHex(16);
        this.sql.exec("INSERT INTO api_keys VALUES (?, ?, 'token', ?, ?, ?, ?, 0)", id, a.name, a.token_hash, a.created_at, a.expires_at, a.last_used_at);
        this.sql.exec("UPDATE agents SET fire_key = ? WHERE account = ? AND fire_url IS NOT NULL", id, a.name);
        this.sql.exec("UPDATE accounts SET token_hash = 'none:' || name WHERE name = ?", a.name);
      }
    });
    // An earlier version that ran in between can have removed accounts without knowing about these.
    this.sql.exec("DELETE FROM sign_ins WHERE account NOT IN (SELECT name FROM accounts WHERE github_id IS NOT NULL)");
    this.sql.exec("DELETE FROM browsers WHERE account NOT IN (SELECT name FROM accounts WHERE github_id IS NOT NULL)");
    this.sql.exec("DELETE FROM api_keys WHERE account NOT IN (SELECT name FROM accounts)");
  }

  // ---- accounts -----------------------------------------------------------

  /**
   * Creates the account, or ends all its keys, and gives it a new one. The key is only ever returned here; the hub keeps
   * its hash. Browsers are signed out too: this is the answer to a leak, and they could create the next key.
   */
  async issueToken(name: string, days: number | null = null): Promise<{ token: string; expires_at: number | null }> {
    const { token, hash } = await newKey();
    const now = Date.now();
    const expires = days === null ? null : now + days * 24 * 3_600_000;
    this.host.transaction(() => {
      this.addAccount(name);
      for (const { id } of this.listKeys(name)) this.dropKey(id);
      this.sql.exec("DELETE FROM browsers WHERE account = ?", name);
      this.sql.exec("INSERT INTO api_keys VALUES (?, ?, 'token', ?, ?, ?, NULL, 0)", randomHex(16), name, hash, now, expires);
    });
    this.recheckWaiters(name);
    return { token, expires_at: expires };
  }
  /** token_hash is left from versions with one token for each account. "none:" is no hash, so nothing matches it. */
  private addAccount(name: string) {
    this.sql.exec("INSERT OR IGNORE INTO accounts (name, token_hash, created_at) VALUES (?1, 'none:' || ?1, ?2)", name, Date.now());
  }

  /** Throws when the database can't be read. */
  check() {
    this.count("SELECT count(*) n FROM (SELECT 1 FROM accounts LIMIT 1)");
  }

  listAccounts() {
    const date = (t: number | null) => (t === null ? null : new Date(t).toISOString().slice(0, 10));
    return this.sql.exec<{ name: string; last_used_at: number | null; github_id: number | null; github_login: string | null; n: number }>(
      `SELECT name, last_used_at, github_id, github_login,
         (SELECT count(*) FROM sign_ins WHERE account = name AND refresh_hash IS NOT NULL AND expires_at > ?) n FROM accounts ORDER BY name`, Date.now()).toArray()
      .map((a) => {
        const keys = this.listKeys(a.name); // the newest first
        return {
          name: a.name, keys: keys.length, token_created: date(keys[0]?.created_at ?? null),
          token_expires: date(keys.some((k) => k.expires_at === null) ? null : Math.max(...keys.map((k) => k.expires_at!), 0) || null), // the last one
          last_used: date(a.last_used_at), github: a.github_id === null ? null : `${a.github_login} (${a.github_id})`, sign_ins: a.n,
        };
      });
  }

  /** Offboarding: removes the account, its agents and every thread it took part in, since replies can quote it. */
  removeAccount(name: string): boolean {
    const removed = this.host.transaction(() => {
      this.sql.exec(`DELETE FROM messages WHERE thread_id IN (
        SELECT thread_id FROM messages WHERE ${owned("sender", "?1")} OR ${owned("recipient", "?1")})`, name);
      this.sql.exec(`DELETE FROM waits WHERE ${owned("address")}`, name);
      this.sql.exec("DELETE FROM agents WHERE account = ?", name);
      this.dropEmptyThreads();
      // A finished wait holds a copy of the messages it delivered.
      this.sql.exec(`DELETE FROM waits WHERE result IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(result, '$.messages')
        WHERE json_extract(value, '$.thread_id') NOT IN (SELECT id FROM threads))`);
      this.dropSignIns(name);
      this.sql.exec("DELETE FROM browsers WHERE account = ?", name);
      this.sql.exec("DELETE FROM api_keys WHERE account = ?", name);
      return this.sql.exec("DELETE FROM accounts WHERE name = ? RETURNING name", name).toArray().length > 0;
    });
    this.recheckWaiters(name);
    return removed;
  }
  /** For streams that stay open without asking the hub anything. Calls "end" when the access ends. An account can have 20. */
  watch(access: Access, end: () => void) {
    const mine = [...this.streams].filter((s) => s.access.account === access.account);
    if (mine.length >= 20) this.endStream(mine[0]);
    const stream = { access, end };
    this.streams.add(stream);
    return () => this.streams.delete(stream);
  }
  private endStream(s: { access: Access; end: () => void }) {
    this.streams.delete(s);
    s.end();
  }
  /** Open calls look again whether they are still allowed, and end if not. */
  private recheckWaiters(account: string) {
    for (const s of [...this.streams]) if (s.access.account === account && this.ended(s.access)) this.endStream(s);
    for (const address of [...this.waiters.keys()]) if (address.startsWith(account + "/")) this.notify(address);
  }
  private dropEmptyThreads() {
    this.sql.exec("DELETE FROM threads WHERE id NOT IN (SELECT thread_id FROM messages)");
  }

  async authenticate(token: string): Promise<Access | null> {
    const hash = await sha256(token);
    const now = Date.now();
    const k = this.sql.exec<{ id: string; account: string; last_used_at: number | null }>(
      "SELECT id, account, last_used_at FROM api_keys WHERE hash = ? AND (expires_at IS NULL OR expires_at > ?)", hash, now).toArray()[0];
    if (!k) return null;
    if ((k.last_used_at ?? 0) < now - 3_600_000) this.sql.exec("UPDATE api_keys SET last_used_at = ? WHERE id = ?", now, k.id);
    this.used(k.account, this.sql.exec<{ t: number | null }>("SELECT last_used_at t FROM accounts WHERE name = ?", k.account).one().t);
    return { account: k.account, key: k.id, signIn: null };
  }
  private used(account: string, last: number | null) {
    const now = Date.now();
    // By the hour is precise enough, and idle sessions ask every 30 seconds.
    if ((last ?? 0) < now - 3_600_000) this.sql.exec("UPDATE accounts SET last_used_at = ? WHERE name = ?", now, account);
  }

  /**
   * Why this access has ended since the request was let in, or null. A sign-in counts here, not its access token: that one
   * may run out during a wait without harm.
   */
  ended(a: Access): string | null {
    if (a.signIn !== null) return this.signIn(a.signIn) ? null : "Your sign-in to the hub was ended.";
    const k = this.sql.exec<{ expires_at: number | null }>("SELECT expires_at FROM api_keys WHERE id = ?", a.key).toArray()[0];
    if (!k) return "Your hub token was replaced or removed.";
    return k.expires_at !== null && k.expires_at <= Date.now() ? "Your hub token has expired." : null;
  }

  // ---- the page, for people --------------------------------------------------

  /** Null if this GitHub user is not allowed here. */
  async startBrowser(github: { id: number; login: string }): Promise<string | null> {
    const { token, hash } = await newToken("a2s_");
    const now = Date.now();
    const account = this.githubAccount(github);
    if (!account) return null;
    this.sql.exec("DELETE FROM browsers WHERE expires_at <= ? OR hash IN (SELECT hash FROM browsers WHERE account = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?)",
      now, account, LIMITS.browsersPerAccount - 1);
    this.sql.exec("INSERT INTO browsers VALUES (?, ?, ?, ?)", hash, account, now, now + this.browserTtlMs);
    return token;
  }
  async browser(token: string): Promise<Browser | null> {
    return this.browserByHash(await sha256(token));
  }
  async endBrowser(token: string) {
    this.sql.exec("DELETE FROM browsers WHERE hash = ?", await sha256(token));
  }
  private browserByHash(hash: string): Browser | null {
    return this.sql.exec<Browser>(`SELECT account, hash, github_id, github_login FROM browsers JOIN accounts ON name = account
      WHERE hash = ? AND browsers.expires_at > ? AND github_id IS NOT NULL`, hash, Date.now()).toArray()[0] ?? null;
  }

  listKeys(account: string): ApiKey[] {
    return this.sql.exec<ApiKey>("SELECT id, name, created_at, expires_at, last_used_at FROM api_keys WHERE account = ? ORDER BY created_at DESC, rowid DESC", account).toArray();
  }
  async createKey(by: Browser, p: { form: string; name: string; days: number | null }): Promise<Result<{ token: string }>> {
    const key = await newKey();
    if (!this.browserByHash(by.hash)) return fail("You were signed out.");
    return this.storeKey(key, { ...p, account: by.account, own: 1 });
  }
  /** Each form works once, also after its key was revoked: browsers can send one again. */
  private storeKey({ token, hash }: { token: string; hash: string }, p: { form: string; account: string; name: string; days: number | null; own: 0 | 1 }): Result<{ token: string }> {
    const now = Date.now();
    if (this.listKeys(p.account).length >= LIMITS.keysPerAccount) return fail(`An account can have ${LIMITS.keysPerAccount} keys. Revoke one first.`);
    this.sql.exec("DELETE FROM used_forms WHERE until <= ?", now);
    if (!this.sql.exec("INSERT OR IGNORE INTO used_forms VALUES (?, ?) RETURNING id", p.form, now + this.browserTtlMs).toArray().length)
      return fail("This key was created already, and its value was shown then. If you don't have it, revoke the key and create another one.");
    this.sql.exec("INSERT INTO api_keys VALUES (?, ?, ?, ?, ?, ?, NULL, ?)", randomHex(16), p.account, p.name, hash, now, p.days === null ? null : now + p.days * 24 * 3_600_000, p.own);
    return { ok: true, token };
  }
  revokeKey(account: string, id: string): boolean {
    if (!this.count("SELECT count(*) n FROM api_keys WHERE id = ? AND account = ?", id, account)) return false;
    this.host.transaction(() => this.dropKey(id));
    this.recheckWaiters(account);
    return true;
  }
  /** The triggers that were set with a key end with it: whoever has the key may have set them. */
  private dropKey(id: string) {
    this.sql.exec("DELETE FROM api_keys WHERE id = ?", id);
    this.sql.exec("UPDATE agents SET fire_url = NULL, fire_token = NULL, fire_key = NULL, wake_error = NULL WHERE fire_key = ?", id);
  }

  /** The clients that signed in, each with its own access. */
  listApps(account: string): { id: string; client_name: string; client_id: string; created_at: number; used_at: number }[] {
    return this.sql.exec<{ id: string; client_name: string; client_id: string; created_at: number; used_at: number }>(
      `SELECT id, client_name, client_id, created_at, used_at FROM sign_ins WHERE account = ? AND refresh_hash IS NOT NULL AND expires_at > ?
       ORDER BY used_at DESC`, account, Date.now()).toArray();
  }
  disconnectApp(account: string, id: string): boolean {
    if (this.signIn(id)?.account !== account) return false;
    this.dropSignIn(id);
    return true;
  }

  hasTrigger(address: string): boolean {
    return Boolean(this.agent(address)?.fire_url);
  }
  /** Its unread messages count as read, so that a role of the same name doesn't get them later. Conversations stay for both sides. */
  removeSession(account: string, address: string): boolean {
    if (this.agent(address)?.account !== account) return false;
    this.host.transaction(() => {
      const now = Date.now();
      this.sql.exec("DELETE FROM agents WHERE address = ?", address);
      this.sql.exec("UPDATE messages SET acked_at = ? WHERE recipient = ? AND acked_at IS NULL", now, address);
      this.sql.exec("UPDATE waits SET status = 'cancelled', updated_at = ? WHERE address = ? AND status = 'working'", now, address);
    });
    this.notify(address);
    return true;
  }

  /** Every browser and every app. The keys too, if asked. */
  signOutEverywhere(account: string, keys: boolean) {
    this.host.transaction(() => {
      this.dropSignIns(account);
      this.sql.exec("DELETE FROM browsers WHERE account = ?", account);
      if (keys) for (const { id } of this.listKeys(account)) this.dropKey(id);
    });
    this.recheckWaiters(account);
  }

  // ---- the page, for the owner -----------------------------------------------

  /** "admin" stands for the admin token that opened the session. With another token, the session is over. */
  async startOwner(admin: string, ttlMs: number): Promise<string> {
    const { token, hash } = await newToken("a2w_");
    const now = Date.now();
    this.sql.exec("DELETE FROM owners WHERE expires_at <= ? OR admin <> ? OR hash IN (SELECT hash FROM owners ORDER BY created_at DESC LIMIT -1 OFFSET ?)", now, admin, LIMITS.browsersPerAccount - 1);
    this.sql.exec("INSERT INTO owners VALUES (?, ?, ?, ?)", hash, admin, now, now + ttlMs);
    return token;
  }
  /** The hash of the session, or null. */
  async owner(token: string, admin: string): Promise<string | null> {
    const hash = await sha256(token);
    this.sql.exec("DELETE FROM owners WHERE admin <> ?", admin); // so that going back to an old token doesn't bring them back
    return this.isOwner({ hash, admin }) ? hash : null;
  }
  private isOwner(o: { hash: string; admin: string }): boolean {
    return this.count("SELECT count(*) n FROM owners WHERE hash = ? AND admin = ? AND expires_at > ?", o.hash, o.admin, Date.now()) > 0;
  }
  async endOwner(token: string) {
    this.sql.exec("DELETE FROM owners WHERE hash = ?", await sha256(token));
  }
  /** Creates the account too, if it is new. */
  async createKeyAsOwner(by: { hash: string; admin: string }, p: { form: string; account: string; name: string; days: number | null }): Promise<Result<{ token: string }>> {
    const key = await newKey();
    if (!this.isOwner(by)) return fail("You were signed out.");
    return this.host.transaction(() => {
      const r = this.storeKey(key, { ...p, own: 0 });
      if (r.ok) this.addAccount(p.account);
      return r;
    });
  }

  // ---- signing in ---------------------------------------------------------

  /** Lets a GitHub user sign in as this account, which is created if needed. A linked account has to be disallowed first. */
  allowGithub(name: string, id: number, login: string): Result<object> {
    const other = this.sql.exec<{ name: string }>("SELECT name FROM accounts WHERE github_id = ? AND name <> ?", id, name).toArray()[0];
    if (other) return fail(`${login} already signs in as ${other.name}.`);
    if (this.count("SELECT count(*) n FROM accounts WHERE name = ? AND github_id <> ?", name, id)) return fail(`${name} belongs to another GitHub user. Use "disallow" first.`);
    this.addAccount(name);
    this.sql.exec("UPDATE accounts SET github_id = ?, github_login = ? WHERE name = ?", id, login, name);
    return { ok: true };
  }

  /** Ends every sign-in of the account and every key made on its page, and allows no new one. Keys from the admin keep working. */
  disallowGithub(name: string): boolean {
    const linked = this.host.transaction(() => {
      this.dropSignIns(name);
      this.sql.exec("DELETE FROM browsers WHERE account = ?", name);
      for (const { id } of this.sql.exec<{ id: string }>("SELECT id FROM api_keys WHERE account = ? AND own = 1", name).toArray()) this.dropKey(id);
      return this.sql.exec("UPDATE accounts SET github_id = NULL, github_login = NULL WHERE name = ? AND github_id IS NOT NULL RETURNING name", name).toArray().length > 0;
    });
    this.recheckWaiters(name);
    return linked;
  }

  /** Whose GitHub account this is. Called in the same step that lets the person in, so an admin's change can't come in between. */
  private githubAccount(github: { id: number; login: string }): string | null {
    return this.sql.exec<{ name: string }>("UPDATE accounts SET github_login = ? WHERE github_id = ? RETURNING name", github.login, github.id).toArray()[0]?.name ?? null;
  }

  /** The one-time code for a client, or null if this GitHub user is not allowed here. */
  async startSignIn(github: { id: number; login: string }, p: { client_id: string; name: string; redirect_uri: string; challenge: string }): Promise<string | null> {
    const code = "a2c_" + randomHex(32);
    const hash = await sha256(code);
    // From here on nothing can come in between, also not the admin.
    const now = Date.now();
    const account = this.githubAccount(github);
    if (!account) return null;
    this.dropOldSignIns();
    const surplus = this.sql.exec<{ id: string }>("SELECT id FROM sign_ins WHERE account = ? ORDER BY used_at DESC LIMIT -1 OFFSET ?", account, LIMITS.signInsPerAccount - 1).toArray();
    for (const { id } of surplus) this.dropSignIn(id);
    this.sql.exec("INSERT INTO sign_ins (id, account, client_id, client_name, redirect_uri, challenge, code_hash, created_at, used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      randomHex(16), account, p.client_id, p.name, p.redirect_uri, p.challenge, hash, now, now, now + this.codeTtlMs);
    return code;
  }

  /** Exchanges a code. It works once: any other attempt with it ends the sign-in, because somebody else has seen it. */
  async redeemCode(p: { code: string; client_id: string; redirect_uri: string; verifier: string }): Promise<Tokens | null> {
    const hash = await sha256(p.code);
    const challenge = await sha256(p.verifier);
    const access = await newToken("a2o_");
    const id = this.sql.exec<{ id: string }>("SELECT id FROM sign_ins WHERE code_hash = ?", hash).toArray()[0]?.id;
    const refresh = await newToken(`a2r_${id}_`);
    const s = id && this.signIn(id);
    if (!s) return null;
    if (s.refresh_hash !== null || s.client_id !== p.client_id || s.redirect_uri !== p.redirect_uri || s.challenge !== base64url(challenge)) {
      this.dropSignIn(s.id);
      return null;
    }
    this.sql.exec("UPDATE sign_ins SET refresh_hash = ?, generation = 1 WHERE id = ?", refresh.hash, s.id);
    return this.tokens(s.id, 1, access, refresh.token);
  }

  /**
   * Exchanges a refresh token for the next one. The old one is then used up, with two exceptions:
   * - Requests that cross: for a moment it gives the same successor again, computed from the token and a stored key.
   * - A lost answer: while nobody has used the new tokens, it gives different ones, and those lost stop working. Without
   *   this, one dropped connection would cut off an idle session for good.
   * Any other use of an old or replaced token means that two parties have it, and ends the sign-in.
   */
  async refresh(p: { token: string; client_id: string }): Promise<Tokens | null> {
    const id = /^a2r_([0-9a-f]{32})_[0-9a-f]{64}$/.exec(p.token)?.[1];
    if (!id) return null;
    const hash = await sha256(p.token);
    const access = await newToken("a2o_");
    const newKey = randomHex(32);
    for (;;) {
      const before = this.signIn(id);
      if (!before || before.client_id !== p.client_id) return null;
      const old = before.previous_hash === hash;
      const crossed = old && Date.now() < before.rotated_at + this.graceMs;
      const key = crossed ? before.next_key! : newKey;
      const next = `a2r_${id}_${await hmac(key, p.token)}`;
      const nextHash = await sha256(next);
      // From here on nothing can come in between.
      const s = this.signIn(id);
      if (!s) return null;
      if (s.generation !== before.generation) continue; // another refresh came first
      if (crossed) return this.tokens(id, s.generation, access, next);
      if (old ? s.confirmed : s.refresh_hash !== hash) {
        this.dropSignIn(id);
        return null;
      }
      if (old) this.sql.exec("DELETE FROM access_tokens WHERE sign_in = ? AND generation = ?", id, s.generation);
      this.sql.exec("UPDATE sign_ins SET refresh_hash = ?, previous_hash = ?, next_key = ?, generation = generation + 1, rotated_at = ?, confirmed = 0 WHERE id = ?",
        nextHash, hash, key, Date.now(), id);
      return this.tokens(id, s.generation + 1, access, next);
    }
  }

  private tokens(id: string, generation: number, access: { token: string; hash: string }, refresh_token: string): Tokens {
    const now = Date.now();
    this.dropOldSignIns();
    this.sql.exec("UPDATE sign_ins SET used_at = ?, expires_at = ? WHERE id = ?", now, now + this.signInTtlMs, id);
    // Sessions that share a sign-in may each refresh and hold their own. Taking one away too early would look like theft later.
    this.sql.exec("DELETE FROM access_tokens WHERE hash IN (SELECT hash FROM access_tokens WHERE sign_in = ? ORDER BY expires_at DESC LIMIT -1 OFFSET 99)", id);
    this.sql.exec("INSERT INTO access_tokens VALUES (?, ?, ?, ?)", access.hash, id, generation, now + this.accessTtlMs);
    return { access_token: access.token, refresh_token, expires_in: Math.floor(this.accessTtlMs / 1000) };
  }

  async authenticateSignIn(token: string, clients: string[]): Promise<Access | null> {
    const hash = await sha256(token);
    const t = this.sql.exec<{ sign_in: string; generation: number }>("SELECT sign_in, generation FROM access_tokens WHERE hash = ? AND expires_at > ?", hash, Date.now()).toArray()[0];
    const s = t && this.signIn(t.sign_in);
    if (!s || !clients.includes(s.client_id)) return null;
    if (!s.confirmed && t.generation === s.generation) this.sql.exec("UPDATE sign_ins SET confirmed = 1 WHERE id = ?", s.id);
    this.used(s.account, this.sql.exec<{ t: number | null }>("SELECT last_used_at t FROM accounts WHERE name = ?", s.account).one().t);
    return { account: s.account, key: null, signIn: s.id };
  }

  /** Signing out: ends the sign-in that this token belongs to. */
  async revoke(token: string): Promise<void> {
    const hash = await sha256(token);
    const s = this.sql.exec<{ id: string; account: string }>(
      "SELECT id, account FROM sign_ins WHERE ? IN (refresh_hash, previous_hash) OR id = (SELECT sign_in FROM access_tokens WHERE hash = ?)", hash, hash).toArray()[0];
    if (s) this.dropSignIn(s.id);
  }

  private signIn(id: string): SignIn | null {
    return this.sql.exec<SignIn>("SELECT * FROM sign_ins WHERE id = ? AND expires_at > ?", id, Date.now()).toArray()[0] ?? null;
  }
  private dropSignIn(id: string) {
    this.sql.exec("DELETE FROM access_tokens WHERE sign_in = ?", id);
    const s = this.sql.exec<{ account: string }>("DELETE FROM sign_ins WHERE id = ? RETURNING account", id).toArray()[0];
    if (s) this.recheckWaiters(s.account);
  }
  private dropSignIns(account: string) {
    this.sql.exec("DELETE FROM access_tokens WHERE sign_in IN (SELECT id FROM sign_ins WHERE account = ?)", account);
    this.sql.exec("DELETE FROM sign_ins WHERE account = ?", account);
  }
  private dropOldSignIns() {
    const now = Date.now();
    this.sql.exec("DELETE FROM sign_ins WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM access_tokens WHERE expires_at <= ? OR sign_in NOT IN (SELECT id FROM sign_ins)", now);
  }

  // ---- sessions -----------------------------------------------------------

  /**
   * Gives the calling session a name. If another session of the same account is using it, the next free one, such as
   * "reviewer-2". If that session is gone, its name goes over to this one, with the messages it hasn't confirmed.
   */
  async join(account: string, p: { name: string; about?: string; as?: string }, canWake: boolean): Promise<Result<{ as: string; name: string; note?: string }>> {
    const asked = withoutCode(p.name);
    if (asked.includes("/") && !asked.startsWith(account + "/")) return fail(`You are "${account}" on this hub, so you can't join as "${asked}". Give only the name, without an account.`);
    const wanted = short(account, asked);
    const exists = this.agent(`${account}/${wanted}`) !== null;
    const base = exists ? wanted : nameOf(wanted);
    if (!base) return fail("The name needs letters from a to z or digits, such as reviewer.");
    if (base.length > NAME && !exists) return fail(`The name can have up to ${NAME} characters. Choose a shorter one.`);
    const now = Date.now();
    const cut = base.slice(0, NAME - 4).replace(/-$/, "");
    const as = p.as ?? (asked === p.name.trim() ? undefined : p.name.trim());
    const mine = as === undefined ? null : this.own(account, as);
    const known = mine && short(account, mine.address);
    if (mine && (known === base || (known!.startsWith(cut + "-") && /^\d+$/.test(known!.slice(cut.length + 1))))) {
      this.sql.exec("UPDATE agents SET description = coalesce(?, description) WHERE address = ?", p.about ?? null, mine.address);
      this.setCanWake(mine.address, canWake);
      return { ok: true, as: this.asOf(mine), name: known! };
    }
    let name = base;
    let old = this.agent(`${account}/${name}`);
    const first = old;
    if (old && this.isRole(old)) {
      this.sql.exec("UPDATE agents SET description = coalesce(?, description), can_wake = ?, joined_at = ?, last_seen = ?, last_call = ? WHERE address = ?", p.about ?? null, Number(canWake), now, now, now, old.address);
      return { ok: true, as: this.asOf(old), name };
    }
    for (let i = 2; old && !this.isGone(old); i++) old = this.agent(`${account}/${name = `${cut}-${i}`}`);
    if (!old && this.addressesFull(account)) return fail(`Your account has ${LIMITS.addressesPerAccount} sessions. Ask your user to remove some on the hub's page.`);
    const address = `${account}/${name}`;
    const key = suffix();
    const waiting = this.host.transaction(() => {
      this.sql.exec(`INSERT INTO agents (address, account, description, last_seen, can_wake, code, joined_at, last_call) VALUES (?1, ?2, coalesce(?3, ''), ?4, ?5, ?6, ?4, ?4)
        ON CONFLICT (address) DO UPDATE SET description = coalesce(?3, description), last_seen = ?4, can_wake = ?5, code = ?6, joined_at = ?4, last_call = ?4, client = NULL, session_ref = NULL`,
        address, account, p.about ?? null, now, Number(canWake), key);
      // If the old session's client comes back, this is the answer it finds.
      if (old) this.sql.exec("UPDATE waits SET status = 'completed', result = ?, updated_at = ? WHERE address = ? AND status = 'working'",
        JSON.stringify({ ok: false, error: this.replaced(name) }), now, address);
      this.sql.exec("UPDATE messages SET leased_until = 0 WHERE recipient = ? AND acked_at IS NULL", address);
      return this.unread(address);
    });
    this.notify(address);
    await this.armAlarm();
    const note = [
      name !== base && first && `Another session of your user is "${base}", or was a moment ago, so you are "${name}". Tell your user. If the other one is closed, they can remove it on the hub's page, and you can join again.`,
      waiting && `${plural(waiting, "message is", "messages are")} waiting for you.`,
    ].filter(Boolean).join(" ");
    return { ok: true, as: `${name}#${key}`, name, ...(note && { note }) };
  }
  private replaced(name: string) {
    return `Another session of your user has joined as "${name}" and took over this name, because the hub had not heard from you for a while. You no longer get messages for "${name}". `
      + "Tell your user, and stop listening. Join under another name only if your user wants that.";
  }
  /** What a session has to pass as "as". */
  private asOf(a: Agent) {
    return a.code === null || a.fire_url ? a.address : `${short(a.account, a.address)}#${a.code}`;
  }
  /**
   * Whether nobody uses this name any more. A client that listens asks again and again, so if it stops, it is gone. Of a session that
   * isn't listening, or has called since, the hub can't know, and leaves it time.
   */
  private isGone(a: Agent): boolean {
    if (this.waiters.has(a.address) || this.hasOpenWait(a.address)) return false;
    const now = Date.now();
    const asked = Math.max(0, ...this.sql.exec<{ id: string; polled_at: number }>("SELECT id, polled_at FROM waits WHERE address = ? AND status = 'working'", a.address).toArray()
      .map((w) => Math.max(this.polls.get(w.id) ?? 0, w.polled_at)));
    if (!asked || a.last_call > asked) return a.last_seen <= now - this.quietMs;
    return a.last_seen <= now - this.goneMs && !(this.host.offline && now < this.startedAt + this.goneMs);
  }
  /** A name that sessions are started for. */
  private isRole(a: Agent): boolean {
    return a.fire_url !== null && this.keyWorks(a.fire_key);
  }
  private unread(address: string): number {
    return this.count("SELECT count(*) n FROM messages WHERE recipient = ? AND acked_at IS NULL AND leased_until = 0", address);
  }

  /** Every session on the hub, or those of one account: first who answers, then by when they were last seen. */
  sessions(account?: string): Session[] {
    const now = Date.now();
    return this.sql.exec<Agent>("SELECT * FROM agents ORDER BY last_seen DESC, address").toArray().filter((a) => account === undefined || a.account === account).map((a) => {
      const waiting = this.unread(a.address);
      const { last_wake_error: problem } = this.wakeProblem(a) as { last_wake_error?: string };
      const text = this.waiters.has(a.address) || this.hasOpenWait(a.address) ? "Listening"
        : a.fire_url && this.keyWorks(a.fire_key) && !problem ? "Starts when a message arrives"
        : a.can_wake && this.busy(a.address) ? "Working on a message" : null;
      return {
        address: a.address, account: a.account, name: short(a.account, a.address), about: a.description, last_seen: a.last_seen, joined_at: a.joined_at, waiting,
        listening: text !== null, older: text === null && !problem && a.last_seen <= now - this.olderMs,
        text: text ?? (problem ? `Could not be started: ${problem}` : waiting ? plural(waiting, "message is waiting", "messages are waiting") : "Not listening"),
      };
    }).sort((a, b) => Number(b.listening) - Number(a.listening) || b.waiting - a.waiting);
  }
  /** It took a message a short time ago and hasn't confirmed it. */
  private busy(address: string): boolean {
    return this.count("SELECT count(*) n FROM messages WHERE recipient = ? AND acked_at IS NULL AND leased_until > ?", address, Date.now()) > 0;
  }

  /**
   * Whom "to" means. A name alone is always a session of one's own account, so another account can't get a message by taking the
   * same name. If only others have it, or one's own is long silent, the sender has to ask its user.
   */
  private resolve(account: string, to: string): Agent | string {
    const who = withoutCode(to).replace(/^@/, "");
    const [theirs, rest] = who.split("/");
    if (rest !== undefined) return this.agent(who) ?? this.agent(`${theirs.trim().toLowerCase()}/${nameOf(rest)}`) ?? this.unknown(account, who);
    const name = nameOf(who);
    const own = this.agent(`${account}/${who}`) ?? this.agent(`${account}/${name}`);
    const others = this.namesakes(account, name);
    if (own && !(others.length && !own.fire_url && own.last_seen <= Date.now() - this.olderMs)) return own;
    if (!others.length) return this.unknown(account, who);
    return `${own ? `Your own "${name}" has been silent for more than a day` : `You have no session called "${name}"`}, but other people on this hub do: ${others.join(", ")}. `
      + `Nothing was sent. Ask your user whom they mean, then send again with the full name${own ? `, or with "${own.address}" for your own` : ""}.`;
  }
  /** Sessions of other accounts with this name that aren't folded away. */
  private namesakes(account: string, name: string): string[] {
    return this.sql.exec<{ address: string }>("SELECT address FROM agents WHERE account <> ?1 AND address = account || '/' || ?2 AND (fire_url IS NOT NULL OR last_seen > ?3) LIMIT 5",
      account, name, Date.now() - this.olderMs).toArray().map((a) => `"${a.address}"`);
  }
  private unknown(account: string, who: string) {
    const all = this.sessions().filter((s) => !s.older).map((s) => short(account, s.address));
    return `There is no session called "${who.slice(0, 80)}" on this hub. ${all.length ? `There are: ${all.slice(0, 20).join(", ")}.` : "Nobody has joined yet."}`;
  }

  // ---- the old tools: register, list_agents, check_inbox, wait_for_message, ack, get_thread, get_context. To be removed in 0.6 ----

  /** Gives the calling session its own address, or hands it back one it had before. */
  async register(account: string, p: { name?: string; description?: string; address?: string; client?: string; session_ref?: string },
    canWake: boolean | null = null): Promise<Result<{ address: string; direction?: string; note?: string }>> {
    const now = Date.now();
    if (p.address) {
      const known = this.own(account, p.address);
      if (!known) return fail(`"${p.address}" is not an address of your account, or it expired. Register again with a name.`);
      this.sql.exec(
        `UPDATE agents SET description = coalesce(?, description), client = coalesce(?, client), session_ref = coalesce(?, session_ref)
         WHERE address = ?`, p.description ?? null, p.client ?? null, p.session_ref ?? null, known.address);
      return this.registered(known.address, canWake);
    }
    if (!p.name || !p.description) return fail("Give a name and a description, or the address you had before.");
    if (this.addressesFull(account))
      return fail(`Your account has ${LIMITS.addressesPerAccount} addresses. Unused ones expire after 7 days.`);
    let address: string;
    do address = `${account}/${p.name}-${suffix()}`; while (this.agent(address));
    this.sql.exec("INSERT INTO agents (address, account, description, last_seen, client, session_ref) VALUES (?, ?, ?, ?, ?, ?)",
      address, account, p.description, now, p.client ?? null, p.session_ref ?? null);
    await this.armAlarm(); // for expiry
    return this.registered(address, canWake);
  }
  private registered(address: string, canWake: boolean | null) {
    if (canWake !== null) this.setCanWake(address, canWake);
    const direction = this.direction(this.agent(address)!);
    return { ok: true as const, address, direction, ...(direction === "one_way" && {
      note: "You can send, but a message can't bring you back once you stop. Tell your user to ask you to check your inbox." }) };
  }
  /** The same session can continue in another client, so every wait updates this. */
  noteCanWake(account: string, as: string, canWake: boolean) {
    const me = this.own(account, as);
    if (me) this.setCanWake(me.address, canWake);
  }
  private setCanWake(address: string, canWake: boolean) {
    this.sql.exec("UPDATE agents SET can_wake = ?1 WHERE address = ?2 AND can_wake IS NOT ?1", Number(canWake), address);
  }
  /** Whether messages reach the session while it is idle. Every session can send. */
  private direction(a: Agent): "bidirectional" | "one_way" | undefined {
    if (a.can_wake || (a.fire_url && this.keyWorks(a.fire_key))) return "bidirectional";
    return a.can_wake === 0 ? "one_way" : undefined;
  }

  /** Session references are only shown to the account that owns them. */
  listAgents(account: string) {
    return this.sql.exec<Agent>("SELECT * FROM agents ORDER BY last_seen DESC").toArray().map((a) => ({
      address: a.address, description: a.description, client: a.client ?? undefined,
      session_ref: a.account === account ? a.session_ref ?? undefined : undefined,
      direction: this.direction(a), reachable: this.reachable(a), last_seen: new Date(a.last_seen).toISOString(), ...this.wakeProblem(a),
    }));
  }
  private reachable(a: Agent): "now" | "soon" | "starts_new_session" | "when_it_checks" {
    if (this.waiters.has(a.address)) return "now";
    if (this.hasOpenWait(a.address)) return "soon";
    return a.fire_url && this.keyWorks(a.fire_key) ? "starts_new_session" : "when_it_checks";
  }
  /** A wait that nobody asked about for a while belongs to a session that is gone. */
  private hasOpenWait(address: string): boolean {
    const now = Date.now();
    // Polls are kept in memory and only noted in the database now and then. After a restart that note has to do.
    const noted = now < this.startedAt + this.goneMs ? this.goneMs + this.noteMs : this.goneMs;
    return this.sql.exec<{ id: string; polled_at: number }>("SELECT id, polled_at FROM waits WHERE address = ? AND status = 'working'", address).toArray()
      .some((w) => (this.polls.get(w.id) ?? 0) > now - this.goneMs || w.polled_at > now - noted);
  }
  private wakeProblem(a: Agent) {
    const gaveUp = a.wake_attempts >= LIMITS.wakeAttempts && Date.now() >= a.last_wake + this.cooldownMs && this.freeAt(a.address) !== null;
    const error = a.wake_error ?? (gaveUp ? "woken but never read its inbox" : null);
    return error ? { last_wake_error: error + (gaveUp ? `; gave up after ${a.wake_attempts} tries` : "") } : {};
  }

  /**
   * Looks up the session that a caller says it is: "name#code" from join, or an address from the old tools. Null if it isn't the
   * caller's, or if another session has taken over the name. Everything a session does goes through here.
   */
  private own(account: string, as: string): Agent | null {
    const [who, code] = as.split("#");
    const address = who.includes("/") ? who : `${account}/${who}`;
    if (!address.startsWith(account + "/")) return null;
    const a = this.agent(address);
    if (!a || !(a.fire_url || a.code === (code ?? null))) return null;
    const now = Date.now();
    this.sql.exec("UPDATE agents SET last_seen = ?1, last_call = ?1 WHERE address = ?2 AND last_call <= ?3", now, address, now - 1000);
    return a;
  }
  /** Clients of idle sessions ask every 30 seconds, and every write counts on Cloudflare's free plan. So their time is only roughly known. */
  private touch(address: string) {
    const now = Date.now();
    this.sql.exec("UPDATE agents SET last_seen = ? WHERE address = ? AND last_seen <= ?", now, address, now - this.noteMs);
  }
  private agent(address: string): Agent | null {
    return this.sql.exec<Agent>("SELECT * FROM agents WHERE address = ?", address).toArray()[0] ?? null;
  }
  private count(query: string, ...args: (string | number)[]): number {
    return this.sql.exec<{ n: number }>(query, ...args).one().n;
  }
  private addressesFull(account: string): boolean {
    return this.count("SELECT count(*) n FROM agents WHERE account = ?", account) >= LIMITS.addressesPerAccount;
  }
  private unregistered(account: string, as: string) {
    const [who, code] = as.split("#");
    const name = short(account, who);
    const there = !name.includes("/") && this.agent(`${account}/${name}`);
    if (there && code !== undefined) return fail(this.replaced(name));
    if (there) return fail(`"as" must be exactly what join returned to you, such as "${name}#k3f9". If you haven't joined in this session, call join first.`);
    return fail(`"${as.slice(0, 90)}" is not a session of your account, or not any more. Call join, and use the "as" it returns.`);
  }

  // ---- messages -----------------------------------------------------------

  /** To somebody ("to"), or as the answer to a message ("reply_to"), which then counts as read. The old tools reply with "thread_id". */
  async send(account: string, p: {
    as: string; to?: string; reply_to?: number; body: string; context?: string; thread_id?: string; subject?: string;
  }): Promise<Result<{ to: string; thread_id: string; message_id: number; delivery: string; messages_left_in_thread: number; next: string }>> {
    const me = this.own(account, p.as);
    if (!me) return this.unregistered(account, p.as);
    const answered = p.reply_to === undefined ? null : this.sql.exec<Message>(`SELECT * FROM messages WHERE id = ? AND ${owned("recipient")}`, p.reply_to, account).toArray()[0];
    if (answered === undefined) return fail(`You got no message ${p.reply_to}. To start a conversation, leave out reply_to and give "to".`);
    if (p.to === undefined && !answered) return fail(`Say whom it is for: "to" with a name from who, or "reply_to" with the id of the message you answer.`);
    const to = p.to === undefined ? this.agent(answered!.sender) ?? `"${short(account, answered!.sender)}" has left this hub, so it can't be answered.` : this.resolve(account, p.to);
    if (typeof to === "string") return fail(to);
    if (answered && to.address !== answered.sender) return fail(`Message ${answered.id} is from "${short(account, answered.sender)}", not from "${short(account, to.address)}". Leave out "to" to answer it, or leave out "reply_to" to start a conversation.`);
    if (to.address === me.address) return fail("You cannot message yourself.");

    const now = Date.now();
    if (this.count(`SELECT count(*) n FROM messages WHERE ${owned("sender")} AND created_at > ?`, account, now - 3_600_000) >= LIMITS.sendsPerHour)
      return fail(`Your account reached ${LIMITS.sendsPerHour} messages this hour. Stop and report to your user.`);
    if (this.count(`SELECT count(*) n FROM messages WHERE ${owned("sender")} AND recipient = ? AND acked_at IS NULL`, account, to.address) >= LIMITS.unreadPerRecipient)
      return fail(`${to.address} already has ${LIMITS.unreadPerRecipient} unread messages from your account. Wait for it to catch up.`);
    // Somebody who answers without reply_to still stays in the conversation, so that its limit counts.
    let threadId = answered?.thread_id ?? p.thread_id ?? this.sql.exec<{ thread_id: string }>(
      "SELECT thread_id FROM messages WHERE recipient = ? AND sender = ? AND acked_at IS NULL AND leased_until > 0 ORDER BY id DESC LIMIT 1", me.address, to.address).toArray()[0]?.thread_id;
    let count = 0;
    if (threadId) {
      if (!this.canRead(account, threadId)) return fail(`No thread "${threadId}" that you take part in.`);
      if (!this.canRead(to.account, threadId))
        return fail(`${to.address} is not part of this thread and would see all of it. Start a new thread instead.`);
      count = this.count("SELECT count(*) n FROM messages WHERE thread_id = ?", threadId);
      if (count >= LIMITS.threadMessages)
        return fail(`This conversation reached its limit of ${LIMITS.threadMessages} messages. Stop and report to your user.`);
    } else {
      threadId = "t_" + crypto.randomUUID().slice(0, 13);
    }
    const thread = threadId;
    const { id } = this.host.transaction(() => {
      this.sql.exec("INSERT OR IGNORE INTO threads VALUES (?, ?, ?)", thread, p.subject ?? "", now);
      // Only what this session was handed itself, and in this conversation: another message may not be dealt with yet.
      if (answered) this.confirm(me.address, answered.id, thread);
      return this.sql.exec<{ id: number }>(
        `INSERT INTO messages (thread_id, sender, recipient, body, context, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        thread, me.address, to.address, p.body, p.context ?? null, now).one();
    });

    const name = short(account, to.address);
    const others = to.account === account ? this.namesakes(account, name) : [];
    const delivery = {
      now: `delivered: "${name}" is listening`, soon: `"${name}" is listening and is told within about 30 seconds`,
      starts_new_session: `queued: a session is started for "${name}"`,
      when_it_checks: to.can_wake && this.busy(to.address) ? `queued: "${name}" is working on another message and reads this one next`
        : `queued: "${name}" is not listening. It reads this only when its user opens that session and says "check a2acloud". Tell your user.${
          others.length ? ` ${others.join(", ")} did not get it; that is somebody else's session.` : ""}`,
    }[this.reachable(to)];
    this.notify(to.address);
    this.sql.exec("UPDATE agents SET wake_attempts = 0 WHERE address = ?", to.address);
    await this.armAlarm();
    const open = me.fire_url ? [] : this.sql.exec<{ id: number }>("SELECT id FROM messages WHERE recipient = ? AND acked_at IS NULL AND leased_until > 0 ORDER BY id", me.address).toArray().map((m) => m.id);
    const next = `To get the answer or the next message, call listen with as: "${this.asOf(me)}".${open.length ? ` If you have already dealt with message ${open.join(", ")}, add seen: ${open.at(-1)}, or you get it again.` : ""}`;
    return { ok: true, to: name, thread_id: threadId, message_id: id, delivery, messages_left_in_thread: LIMITS.threadMessages - count - 1, next };
  }

  /**
   * Hands out the messages that this session hasn't confirmed, and waits up to waitMs when there are none. "seen" is the last message
   * it has dealt with: only the session itself can know what reached it, because an answer can get lost on the way.
   */
  async listen(access: Access, as: string, seen: number | undefined, waitMs: number, gone?: AbortSignal): Promise<Result<Delivery>> {
    const me = this.own(access.account, as);
    if (!me) return this.unregistered(access.account, as);
    const now = Date.now();
    if (seen !== undefined) this.confirm(me.address, seen);
    const deadline = now + waitMs;
    const { mine, end } = this.newest(me.address);
    try {
      for (let first = true; ; first = false) {
        const ended = this.ended(access);
        if (ended) return fail(ended);
        if (this.agent(me.address)?.code !== me.code) return this.unregistered(access.account, as);
        if (!mine() || gone?.aborted) return { ok: true, as: this.asOf(me), messages: [], more: false, role: false, replaced: true };
        const got = await this.hand(me, first && !me.fire_url); // those who share a role leave each other's messages alone
        if (got.messages.length || Date.now() >= deadline) return { ok: true, ...got };
        await this.wait(me.address, Math.min(deadline, this.freeAt(me.address) ?? deadline) - Date.now(), gone);
      }
    } finally {
      end();
    }
  }
  /**
   * Message "id" and those before it count as read, if they were handed out together with it or later. Others were not in what the
   * session saw: they are with another session of the same role, or held back because they got lost too often.
   */
  private confirm(address: string, id: number, thread: string | null = null) {
    this.sql.exec(`UPDATE messages SET acked_at = ?1 WHERE recipient = ?2 AND id <= ?3 AND acked_at IS NULL AND (?4 IS NULL OR thread_id = ?4)
      AND leased_until > 0 AND leased_until >= (SELECT leased_until FROM messages WHERE recipient = ?2 AND id <= ?3 AND leased_until > 0 ORDER BY id DESC LIMIT 1)`, Date.now(), address, id, thread);
  }
  /** A call that waits ends when the same session makes a newer one: its client may be gone, and it would take a message to nobody. */
  private newest(address: string) {
    const call = Symbol();
    this.listens.set(address, call);
    this.notify(address);
    const mine = () => this.listens.get(address) === call;
    return { mine, end: () => { if (mine()) this.listens.delete(address); } };
  }
  /** "again": the session asks itself, so whatever it was handed before and didn't confirm has not reached it. */
  private async hand(a: Agent, again: boolean): Promise<Delivery> {
    const { messages, more } = await this.take(a.address, again);
    return { as: this.asOf(a), more, role: a.fire_url !== null, messages: messages.map((m) => ({
      ...view(m), context: m.context, again: m.offered > 0,
      subject: this.sql.exec<{ subject: string }>("SELECT subject FROM threads WHERE id = ?", m.thread_id).toArray()[0]?.subject ?? "",
      // Somebody who took over the name knows nothing of what was said before.
      earlier: a.joined_at === null ? [] : this.sql.exec<{ from: string; body: string }>(
        'SELECT sender "from", substr(body, 1, 1000) body FROM (SELECT * FROM messages WHERE thread_id = ? AND id < ? AND created_at < ? ORDER BY id DESC LIMIT 5) ORDER BY id', m.thread_id, m.id, a.joined_at).toArray(),
    })) };
  }

  /** The same for the old tools, which confirm with ack. Messages come without their context. */
  async checkInbox(access: Access, as: string, waitMs: number, gone?: AbortSignal): Promise<Result<Inbox>> {
    const me = this.own(access.account, as);
    if (!me) return this.unregistered(access.account, as);
    const deadline = Date.now() + waitMs;
    const { mine, end } = waitMs ? this.newest(me.address) : { mine: () => true, end: () => {} };
    try {
      for (;;) {
        const ended = this.ended(access);
        if (ended) return fail(ended);
        if (this.agent(me.address)?.code !== me.code) return this.unregistered(access.account, as);
        if (!mine() || gone?.aborted) return { ok: true, messages: [], more: false };
        const { messages, more } = await this.take(me.address);
        const inbox = { messages: messages.map(view), more };
        const now = Date.now();
        if (inbox.messages.length || now >= deadline) return { ok: true, ...inbox };
        await this.wait(me.address, Math.min(deadline, this.freeAt(me.address) ?? deadline) - now, gone);
      }
    } finally {
      end();
    }
  }

  /** Reserves messages for whoever asked. If they aren't confirmed, they are free again after the lease. */
  private async take(address: string, again = false): Promise<{ messages: Message[]; more: boolean }> {
    const now = Date.now();
    const rows = this.sql.exec<Message>(
      "SELECT * FROM messages WHERE recipient = ?1 AND acked_at IS NULL AND (leased_until <= ?2 OR (?3 AND offered < ?4)) ORDER BY id LIMIT ?5",
      address, now, Number(again), LIMITS.offers, LIMITS.inboxPage + 1).toArray();
    let size = 0;
    const page = rows.slice(0, LIMITS.inboxPage).filter((m, i) => (size += m.body.length + (m.context?.length ?? 0)) <= LIMITS.deliveryChars || i === 0);
    for (const m of page) this.sql.exec("UPDATE messages SET leased_until = ?, offered = offered + 1 WHERE id = ?", now + this.leaseMs, m.id);
    if (page.length) {
      this.sql.exec("UPDATE agents SET wake_attempts = 0, wake_error = NULL WHERE address = ?", address);
      this.notify(address); // other waiters now need to know when this lease ends
      await this.armAlarm(); // to look again if this session dies before it confirms
    }
    return { messages: page, more: rows.length > page.length };
  }

  // ---- waits as MCP tasks -------------------------------------------------

  /** One per address: a session that waits again has lost track of the earlier wait. */
  async openWait(account: string, as: string, listen: boolean): Promise<Wait | null> {
    const me = this.own(account, as);
    if (!me) return null;
    const now = Date.now();
    this.sql.exec("DELETE FROM waits WHERE address = ? AND status <> 'working'", me.address);
    this.sql.exec("UPDATE waits SET status = 'cancelled', updated_at = ? WHERE address = ? AND status = 'working'", now, me.address);
    const id = (listen ? "listen-" : "") + crypto.randomUUID();
    this.sql.exec("INSERT INTO waits VALUES (?, ?, ?, ?, ?, 'working', NULL)", id, me.address, now, now, now);
    await this.armAlarm();
    return this.findWait(account, id);
  }

  /** Called on every poll. The first poll after a message arrives takes the message and ends the wait. */
  async pollWait(account: string, id: string): Promise<Wait | null> {
    const w = this.findWait(account, id);
    if (!w || w.status !== "working") return w;
    const now = Date.now();
    this.touch(w.address); // the session is alive
    this.polls.set(id, now);
    if (w.polled_at <= now - this.noteMs) this.sql.exec("UPDATE waits SET polled_at = ? WHERE id = ?", now, id);
    const me = this.agent(w.address);
    if (!me) return w;
    const old = async () => { const { messages, more } = await this.take(w.address); return { messages: messages.map(view), more }; };
    const inbox = id.startsWith("listen-") ? await this.hand(me, false) : await old();
    if (inbox.messages.length)
      this.sql.exec("UPDATE waits SET status = 'completed', result = ?, updated_at = ? WHERE id = ?", JSON.stringify({ ok: true, ...inbox }), now, id);
    return this.findWait(account, id);
  }

  cancelWait(account: string, id: string): boolean {
    if (!this.findWait(account, id)) return false;
    this.sql.exec("UPDATE waits SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'working'", Date.now(), id);
    return true;
  }

  private findWait(account: string, id: string): Wait | null {
    return this.sql.exec<Wait>(`SELECT * FROM waits WHERE id = ? AND ${owned("address")}`, id, account).toArray()[0] ?? null;
  }

  ack(account: string, as: string, ids: number[]): Result<{ acked: number }> {
    const me = this.own(account, as);
    if (!me) return this.unregistered(account, as);
    let acked = 0;
    for (const id of ids)
      acked += this.sql.exec("UPDATE messages SET acked_at = ? WHERE id = ? AND recipient = ? AND acked_at IS NULL RETURNING id",
        Date.now(), id, me.address).toArray().length;
    return { ok: true, acked };
  }

  getThread(account: string, threadId: string, limit: number): Result<{ subject: string; total: number; messages: ReturnType<typeof view>[] }> {
    if (!this.canRead(account, threadId)) return fail(`No thread "${threadId}" that you take part in.`);
    const { subject } = this.sql.exec<{ subject: string }>("SELECT subject FROM threads WHERE id = ?", threadId).one();
    const n = this.count("SELECT count(*) n FROM messages WHERE thread_id = ?", threadId);
    const rows = this.sql.exec<Message>("SELECT * FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT ?", threadId, limit).toArray();
    return { ok: true, subject, total: n, messages: rows.reverse().map(view) };
  }

  getContext(account: string, messageId: number): Result<{ from: string; context: string }> {
    const m = this.sql.exec<Message>("SELECT * FROM messages WHERE id = ?", messageId).toArray()[0];
    if (!m || !this.canRead(account, m.thread_id)) return fail(`No message ${messageId} in a thread you take part in.`);
    if (!m.context) return fail(`Message ${messageId} has no context attached.`);
    return { ok: true, from: m.sender, context: m.context };
  }

  private canRead(account: string, threadId: string): boolean {
    return this.count(`SELECT count(*) n FROM messages WHERE thread_id = ?1 AND (${owned("sender", "?2")} OR ${owned("recipient", "?2")})`,
      threadId, account) > 0;
  }

  // ---- listening ----------------------------------------------------------

  private wait(address: string, ms: number, gone?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(address) ?? new Set();
      this.waiters.set(address, set);
      const done = () => {
        clearTimeout(timer);
        gone?.removeEventListener("abort", done);
        set.delete(done);
        if (!set.size && this.waiters.get(address) === set) this.waiters.delete(address);
        resolve();
      };
      const timer = setTimeout(done, ms);
      gone?.addEventListener("abort", done, { once: true });
      set.add(done);
    });
  }
  private notify(address: string) {
    for (const done of [...(this.waiters.get(address) ?? [])]) done();
  }

  // ---- waking (routine /fire) ----------------------------------------------

  /** Creates the standing role "account/role" if needed. With a null url it stops being woken and expires like a session. */
  async setWake(access: Access, p: { role: string; description?: string; url: string | null; token: string | null }): Promise<Result<{ address: string }>> {
    const { account, key } = access;
    if (nameOf(p.role) !== p.role && !this.agent(`${account}/${p.role}`)) return fail("The role can't have two hyphens in a row, or one at the end.");
    if (p.url !== null && !(p.url.startsWith((this.config.FIRE_URL_PREFIX ?? FIRE_URL_PREFIX)) && new URL(p.url).href === p.url))
      return fail(`url must start with ${(this.config.FIRE_URL_PREFIX ?? FIRE_URL_PREFIX)}`);
    if (p.token !== null && !this.config.WAKE_KEY) return fail("This hub has no WAKE_KEY, so it can't store routine tokens.");
    const sealed = p.token === null ? null : await seal(this.config.WAKE_KEY!, p.token);
    // Both the body and the lines above take a while. The key may have ended since.
    const ended = this.ended(access);
    if (ended) return fail(ended);
    const address = `${account}/${p.role}`;
    if (!this.agent(address) && this.addressesFull(account)) return fail(`Your account has ${LIMITS.addressesPerAccount} addresses. Unused ones expire after 7 days.`);
    this.sql.exec(
      `INSERT INTO agents (address, account, description, last_seen, fire_url, fire_token, fire_key) VALUES (?1, ?2, coalesce(?3, ''), ?4, ?5, ?6, ?7)
       ON CONFLICT (address) DO UPDATE SET description = coalesce(?3, description), last_seen = ?4, fire_url = ?5, fire_token = ?6, fire_key = ?7,
         wake_attempts = 0, blocked_until = 0, wake_error = NULL`,
      address, account, p.description ?? null, Date.now(), p.url, sealed, p.url === null ? null : key);
    await this.armAlarm(); // mail may already be waiting
    return { ok: true, address };
  }

  /** When the next unacked message is, or becomes, free to read. Null when there is none. */
  private freeAt(address: string, offers = 1e9): number | null {
    return this.sql.exec<{ t: number | null }>(
      "SELECT min(max(created_at, leased_until)) t FROM messages WHERE recipient = ? AND acked_at IS NULL AND offered < ?", address, offers).one().t;
  }

  /**
   * When this agent should be woken. Always derived from the messages, never stored: a stored time would have to be
   * corrected by every send, read, lease end and trigger change.
   */
  private wakeAt(a: Agent): number {
    // Sessions that read a message several times and never confirmed it won't do better the next time.
    let t = this.freeAt(a.address, LIMITS.offers);
    if (t === null || !a.fire_url || a.wake_attempts >= LIMITS.wakeAttempts) return Infinity;
    // A session that waits for this role is about to be told; give it one lease period before starting another.
    if (this.hasOpenWait(a.address)) t += this.leaseMs;
    return Math.max(t, a.last_wake + this.cooldownMs, a.blocked_until);
  }
  /** A trigger works as long as the key that set it. */
  private keyWorks(id: string | null): boolean {
    return id !== null && this.count("SELECT count(*) n FROM api_keys WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)", id, Date.now()) > 0;
  }
  private wakeable(): Agent[] {
    return this.sql.exec<Agent>("SELECT * FROM agents WHERE fire_url IS NOT NULL").toArray().filter((a) => this.keyWorks(a.fire_key));
  }
  private async armAlarm() {
    const oldest = this.sql.exec<{ created_at: number }>("SELECT created_at FROM messages ORDER BY id LIMIT 1").toArray()[0];
    const { seen } = this.sql.exec<{ seen: number | null }>("SELECT min(last_seen) seen FROM agents WHERE fire_url IS NULL").one();
    const t = Math.min(oldest ? oldest.created_at + this.retentionMs : Infinity, seen === null ? Infinity : seen + this.sessionTtlMs, ...this.wakeable().map((a) => this.wakeAt(a)));
    await this.host.schedule(t === Infinity ? null : Math.max(t, Date.now()));
  }

  /** Deletes what is too old and starts sessions that are due. */
  async tick() {
    const cutoff = Date.now() - this.retentionMs;
    this.sql.exec("DELETE FROM messages WHERE created_at <= ?", cutoff);
    this.dropEmptyThreads();
    this.sql.exec("UPDATE threads SET subject = '' WHERE created_at <= ?", cutoff); // the thread itself may still be in use
    const unused = Date.now() - this.sessionTtlMs;
    this.sql.exec("DELETE FROM agents WHERE fire_url IS NULL AND last_seen <= ?", unused);
    this.sql.exec("DELETE FROM waits WHERE created_at <= ?", unused);
    this.dropOldSignIns();
    for (const [id, at] of this.polls) if (at <= Date.now() - this.goneMs) this.polls.delete(id);
    await Promise.all(this.wakeable().filter((a) => this.wakeAt(a) <= Date.now()).map((a) => this.wake(a)));
    await this.armAlarm();
  }

  private async wake(a: Agent) {
    // Recorded before the request: /fire has no idempotency key, so a crash must not cause a second fire at once.
    this.sql.exec("UPDATE agents SET last_wake = ?, wake_attempts = wake_attempts + 1 WHERE address = ?", Date.now(), a.address);
    let error: string | null = null;
    let blockedUntil = 0;
    try {
      const res = await fetch(a.fire_url!, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(20_000),
        headers: {
          authorization: `Bearer ${await open(this.config.WAKE_KEY!, a.fire_token!)}`,
          "anthropic-version": "2026-10-21", "content-type": "application/json",
        },
        // No message text here: the woken session reads it from the hub, where the sender is known.
        body: JSON.stringify({ text: `New messages on a2acloud for the role "${short(a.account, a.address)}". Join a2acloud as "${short(a.account, a.address)}" and listen.` }),
      });
      if (!res.ok) {
        error = `fire returned HTTP ${res.status}`;
        blockedUntil = Date.now() + 1000 * (Number(res.headers.get("retry-after")) || 0);
      }
    } catch (e) {
      error = `fire failed: ${(e as Error).name}`;
    }
    console.log(JSON.stringify({ event: "wake", agent: a.address, attempt: a.wake_attempts + 1, error }));
    // Only if the trigger is still the one that was used.
    this.sql.exec("UPDATE agents SET wake_error = ?, blocked_until = ? WHERE address = ? AND fire_url = ?",
      error, blockedUntil, a.address, a.fire_url);
  }
}
