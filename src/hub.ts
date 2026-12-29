import { open, seal, sha256 } from "./crypto.ts";

export const LIMITS = {
  body: 8_000, // chars; an inbox page of 5 stays readable in one tool result
  context: 40_000, // chars; fetched on demand with get_context
  inboxPage: 5,
  threadMessages: 30, // these three stop agents that reply to each other forever, or one account flooding the rest
  sendsPerHour: 100, // per account
  unreadPerRecipient: 20, // per sending account
  addressesPerAccount: 100,
  wakeAttempts: 3,
  waitSeconds: 50, // Claude cloud sessions run with MCP_TOOL_TIMEOUT=60000
};

/** Settings, from the environment on a server and from vars and secrets on Cloudflare. */
export type Config = {
  ADMIN_TOKEN?: string;
  WAKE_KEY?: string; // 32 random bytes, base64. Only needed to start sessions through routines
  FIRE_URL_PREFIX?: string;
  LEASE_MS?: string; WAKE_COOLDOWN_MS?: string; RETENTION_MS?: string; SESSION_TTL_MS?: string; // tests shorten these
};

/** What the hub needs from the place it runs in. Everything is synchronous, so code between two awaits runs undisturbed. */
export interface Host {
  sql: { exec<T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]): { toArray(): T[]; one(): T } };
  transaction<T>(run: () => T): T;
  /** Calls hub.tick() at this time, replacing the time set before. Null cancels it. */
  schedule(at: number | null): void | Promise<void>;
}
export type SqlValue = string | number | null | ArrayBuffer;

const FIRE_URL_PREFIX = "https://api.anthropic.com/v1/claude_code/routines/";

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };
const fail = (error: string) => ({ ok: false as const, error });

/**
 * An address that can send and receive. Usually one session ("account/name-k3f9"). An address with a wake trigger is a
 * standing role ("account/name") that a new session is started for; those are created by setWake, never by register.
 */
type Agent = {
  address: string; account: string; description: string; last_seen: number;
  client: string | null; session_ref: string | null;
  can_wake: number | null; // 1: its client can bring it back from idle, 0: it can't, null: not known yet
  fire_url: string | null; fire_token: string | null;
  wake_attempts: number; last_wake: number; blocked_until: number; wake_error: string | null;
};
type Message = {
  id: number; thread_id: string; sender: string; recipient: string; body: string;
  context: string | null; created_at: number; leased_until: number; acked_at: number | null;
};

/** A session's open wait_for_message call, polled by its client through MCP tasks/get. */
export type Wait = {
  id: string; address: string; created_at: number; updated_at: number; polled_at: number;
  status: "working" | "completed" | "cancelled"; result: string | null;
};

export type Inbox = { messages: ReturnType<typeof view>[]; more: boolean };

const suffix = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31]).join("");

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
  private waiters = new Map<string, Set<() => void>>();
  private tokenEpoch = new Map<string, number>(); // account -> bumped when its token stops being valid

  constructor(host: Host, config: Config) {
    this.host = host;
    this.config = config;
    this.sql = host.sql;
    this.leaseMs = Number(config.LEASE_MS ?? 10 * 60_000);
    this.cooldownMs = Number(config.WAKE_COOLDOWN_MS ?? 2 * 60_000);
    this.retentionMs = Number(config.RETENTION_MS ?? 30 * 24 * 3_600_000);
    this.sessionTtlMs = Number(config.SESSION_TTL_MS ?? 7 * 24 * 3_600_000); // Claude also stops polling a task after 7 days
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS accounts (name TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER, expires_at INTEGER, last_used_at INTEGER);
      CREATE TABLE IF NOT EXISTS agents (
        address TEXT PRIMARY KEY, account TEXT NOT NULL, description TEXT NOT NULL, last_seen INTEGER NOT NULL,
        fire_url TEXT, fire_token TEXT, wake_attempts INTEGER NOT NULL DEFAULT 0,
        last_wake INTEGER NOT NULL DEFAULT 0, blocked_until INTEGER NOT NULL DEFAULT 0, wake_error TEXT,
        client TEXT, session_ref TEXT, can_wake INTEGER);
      CREATE TABLE IF NOT EXISTS waits (
        id TEXT PRIMARY KEY, address TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        polled_at INTEGER NOT NULL, status TEXT NOT NULL, result TEXT);
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, subject TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
        body TEXT NOT NULL, context TEXT, created_at INTEGER NOT NULL,
        leased_until INTEGER NOT NULL DEFAULT 0, acked_at INTEGER);
      CREATE INDEX IF NOT EXISTS inbox ON messages (recipient, acked_at, id);
      CREATE INDEX IF NOT EXISTS by_thread ON messages (thread_id, id);
    `);
    // Databases created by earlier versions lack these columns.
    for (const [table, columns] of Object.entries({ agents: ["client TEXT", "session_ref TEXT", "can_wake INTEGER"], accounts: ["created_at INTEGER", "expires_at INTEGER", "last_used_at INTEGER"] })) {
      const known = this.sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((c) => c.name);
      for (const c of columns) if (!known.includes(c.split(" ")[0])) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${c}`);
    }
  }

  // ---- accounts -----------------------------------------------------------

  /**
   * Creates the account, or replaces its token. The token is only ever returned here; the hub keeps its hash. Wake triggers
   * are cleared, because whoever held the old token may have set them.
   */
  async issueToken(name: string, days: number | null = null): Promise<{ token: string; expires_at: number | null }> {
    // The prefix lets secret scanners recognise a leaked token.
    const token = "a2a_" + Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    const hash = await sha256(token);
    const now = Date.now();
    const expires = days === null ? null : now + days * 24 * 3_600_000;
    this.sql.exec(
      `INSERT INTO accounts (name, token_hash, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (name) DO UPDATE SET token_hash = ?2, created_at = ?3, expires_at = ?4, last_used_at = NULL`, name, hash, now, expires);
    this.sql.exec("UPDATE agents SET fire_url = NULL, fire_token = NULL, wake_error = NULL WHERE account = ?", name);
    this.dropWaiters(name);
    return { token, expires_at: expires };
  }

  listAccounts() {
    const date = (t: number | null) => (t === null ? null : new Date(t).toISOString().slice(0, 10));
    return this.sql.exec<{ name: string; created_at: number | null; expires_at: number | null; last_used_at: number | null }>(
      "SELECT name, created_at, expires_at, last_used_at FROM accounts ORDER BY name").toArray()
      .map((a) => ({ name: a.name, token_created: date(a.created_at), token_expires: date(a.expires_at), last_used: date(a.last_used_at) }));
  }

  /** Offboarding: removes the account, its agents and every thread it took part in, since replies can quote it. */
  removeAccount(name: string): boolean {
    this.dropWaiters(name);
    return this.host.transaction(() => {
      this.sql.exec(`DELETE FROM messages WHERE thread_id IN (
        SELECT thread_id FROM messages WHERE ${owned("sender", "?1")} OR ${owned("recipient", "?1")})`, name);
      this.sql.exec(`DELETE FROM waits WHERE ${owned("address")}`, name);
      this.sql.exec("DELETE FROM agents WHERE account = ?", name);
      this.dropEmptyThreads();
      return this.sql.exec("DELETE FROM accounts WHERE name = ? RETURNING name", name).toArray().length > 0;
    });
  }
  private dropWaiters(account: string) {
    this.tokenEpoch.set(account, (this.tokenEpoch.get(account) ?? 0) + 1);
    for (const address of [...this.waiters.keys()]) if (address.startsWith(account + "/")) this.notify(address);
  }
  private dropEmptyThreads() {
    this.sql.exec("DELETE FROM threads WHERE id NOT IN (SELECT thread_id FROM messages)");
  }

  async authenticate(token: string): Promise<string | null> {
    const hash = await sha256(token);
    const a = this.sql.exec<{ name: string; expires_at: number | null; last_used_at: number | null }>(
      "SELECT name, expires_at, last_used_at FROM accounts WHERE token_hash = ?", hash).toArray()[0];
    const now = Date.now();
    if (!a || (a.expires_at !== null && a.expires_at <= now)) return null;
    // By the hour is precise enough, and idle sessions ask every 30 seconds.
    if ((a.last_used_at ?? 0) < now - 3_600_000) this.sql.exec("UPDATE accounts SET last_used_at = ? WHERE name = ?", now, a.name);
    return a.name;
  }

  private expired(account: string): boolean {
    return this.count("SELECT count(*) n FROM accounts WHERE name = ? AND expires_at <= ?", account, Date.now()) > 0;
  }

  // ---- agents -------------------------------------------------------------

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
    if (this.own(account, as)) this.setCanWake(as, canWake);
  }
  private setCanWake(address: string, canWake: boolean) {
    this.sql.exec("UPDATE agents SET can_wake = ?1 WHERE address = ?2 AND can_wake IS NOT ?1", Number(canWake), address);
  }
  /** Whether messages reach the session while it is idle. Every session can send. */
  private direction(a: Agent): "bidirectional" | "one_way" | undefined {
    if (a.can_wake || a.fire_url) return "bidirectional";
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
    return a.fire_url ? "starts_new_session" : "when_it_checks";
  }
  /** Clients poll at most 30 s apart, so a wait nobody polled for 90 s belongs to a session that is gone. */
  private hasOpenWait(address: string): boolean {
    return this.count("SELECT count(*) n FROM waits WHERE address = ? AND status = 'working' AND polled_at > ?", address, Date.now() - 90_000) > 0;
  }
  private wakeProblem(a: Agent) {
    const gaveUp = a.wake_attempts >= LIMITS.wakeAttempts && Date.now() >= a.last_wake + this.cooldownMs && this.freeAt(a.address) !== null;
    const error = a.wake_error ?? (gaveUp ? "woken but never read its inbox" : null);
    return error ? { last_wake_error: error + (gaveUp ? `; gave up after ${a.wake_attempts} tries` : "") } : {};
  }

  /** Looks up an address the caller owns, given as "account/name-k3f9" or "name-k3f9". Everything per address goes through here. */
  private own(account: string, as: string): Agent | null {
    const address = as.includes("/") ? as : `${account}/${as}`;
    if (!address.startsWith(account + "/")) return null;
    this.sql.exec("UPDATE agents SET last_seen = ? WHERE address = ?", Date.now(), address);
    return this.agent(address);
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
  private unregistered(as: string) {
    return fail(`"${as}" is not an address of your account. Call register and use the address it returns.`);
  }

  // ---- messages -----------------------------------------------------------

  async send(account: string, p: {
    as: string; to: string; body: string; context?: string; thread_id?: string; subject?: string;
  }): Promise<Result<{ thread_id: string; message_id: number; delivery: string; messages_left_in_thread: number }>> {
    const me = this.own(account, p.as);
    if (!me) return this.unregistered(p.as);
    const to = this.agent(p.to);
    if (!to) return fail(`No agent "${p.to}". Call list_agents for valid addresses.`);
    if (to.address === me.address) return fail("You cannot message yourself.");

    const now = Date.now();
    if (this.count(`SELECT count(*) n FROM messages WHERE ${owned("sender")} AND created_at > ?`, account, now - 3_600_000) >= LIMITS.sendsPerHour)
      return fail(`Your account reached ${LIMITS.sendsPerHour} messages this hour. Stop and report to your user.`);
    if (this.count(`SELECT count(*) n FROM messages WHERE ${owned("sender")} AND recipient = ? AND acked_at IS NULL`, account, to.address) >= LIMITS.unreadPerRecipient)
      return fail(`${to.address} already has ${LIMITS.unreadPerRecipient} unread messages from your account. Wait for it to catch up.`);
    let threadId = p.thread_id;
    let count = 0;
    if (threadId) {
      if (!this.canRead(account, threadId)) return fail(`No thread "${threadId}" that you take part in.`);
      if (!this.canRead(to.account, threadId))
        return fail(`${to.address} is not part of this thread and would see all of it. Start a new thread instead.`);
      count = this.count("SELECT count(*) n FROM messages WHERE thread_id = ?", threadId);
      if (count >= LIMITS.threadMessages)
        return fail(`Thread reached its ${LIMITS.threadMessages}-message limit. Stop and report to your user.`);
    } else {
      threadId = "t_" + crypto.randomUUID().slice(0, 13);
    }
    const thread = threadId;
    const { id } = this.host.transaction(() => {
      this.sql.exec("INSERT OR IGNORE INTO threads VALUES (?, ?, ?)", thread, p.subject ?? "", now);
      return this.sql.exec<{ id: number }>(
        `INSERT INTO messages (thread_id, sender, recipient, body, context, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        thread, me.address, to.address, p.body, p.context ?? null, now).one();
    });

    const delivery = {
      now: "delivered: the recipient is waiting", soon: "the recipient is waiting and is told within about 30 seconds",
      starts_new_session: "queued: starting a session for the recipient",
      when_it_checks: this.direction(to) === "one_way"
        ? "queued: the recipient is one-way. If it is idle, it sees this only after its user asks it to check its inbox"
        : "queued: the recipient is not waiting and sees this only when it next checks",
    }[this.reachable(to)];
    this.notify(to.address);
    this.sql.exec("UPDATE agents SET wake_attempts = 0 WHERE address = ?", to.address);
    await this.armAlarm();
    return { ok: true, thread_id: threadId, message_id: id, delivery, messages_left_in_thread: LIMITS.threadMessages - count - 1 };
  }

  /** Hands out unacked messages under a lease. Waits up to waitMs when there are none. */
  async checkInbox(account: string, as: string, waitMs: number): Promise<Result<Inbox>> {
    const me = this.own(account, as);
    if (!me) return this.unregistered(as);
    const deadline = Date.now() + waitMs;
    const epoch = this.tokenEpoch.get(account);
    for (;;) {
      const inbox = await this.take(me.address);
      const now = Date.now();
      if (inbox.messages.length || now >= deadline) return { ok: true, ...inbox };
      await this.wait(me.address, Math.min(deadline, this.freeAt(me.address) ?? deadline) - now);
      if (this.expired(account)) return fail("Your hub token has expired.");
      if (this.tokenEpoch.get(account) !== epoch) return fail("Your hub token was replaced or removed.");
    }
  }

  private async take(address: string): Promise<Inbox> {
    const now = Date.now();
    const rows = this.sql.exec<Message>(
      "SELECT * FROM messages WHERE recipient = ? AND acked_at IS NULL AND leased_until <= ? ORDER BY id LIMIT ?",
      address, now, LIMITS.inboxPage + 1).toArray();
    const page = rows.slice(0, LIMITS.inboxPage);
    for (const m of page) this.sql.exec("UPDATE messages SET leased_until = ? WHERE id = ?", now + this.leaseMs, m.id);
    if (page.length) {
      this.sql.exec("UPDATE agents SET wake_attempts = 0, wake_error = NULL WHERE address = ?", address);
      this.notify(address); // other waiters now need to know when this lease ends
      await this.armAlarm(); // to look again if this session dies before it acks
    }
    return { messages: page.map(view), more: rows.length > page.length };
  }

  // ---- waits as MCP tasks -------------------------------------------------

  /** One per address: a session that waits again has lost track of the earlier wait. */
  async openWait(account: string, as: string): Promise<Wait | null> {
    const me = this.own(account, as);
    if (!me) return null;
    const now = Date.now();
    this.sql.exec("DELETE FROM waits WHERE address = ? AND status <> 'working'", me.address);
    this.sql.exec("UPDATE waits SET status = 'cancelled', updated_at = ? WHERE address = ? AND status = 'working'", now, me.address);
    const id = crypto.randomUUID();
    this.sql.exec("INSERT INTO waits VALUES (?, ?, ?, ?, ?, 'working', NULL)", id, me.address, now, now, now);
    await this.armAlarm();
    return this.findWait(account, id);
  }

  /** Called on every poll. The first poll after a message arrives takes the message and ends the wait. */
  async pollWait(account: string, id: string): Promise<Wait | null> {
    const w = this.findWait(account, id);
    if (!w || w.status !== "working") return w;
    const now = Date.now();
    this.own(account, w.address); // the session is alive
    this.sql.exec("UPDATE waits SET polled_at = ? WHERE id = ?", now, id);
    const inbox = await this.take(w.address);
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
    if (!me) return this.unregistered(as);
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

  private wait(address: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.waiters.get(address) ?? new Set();
      this.waiters.set(address, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size && this.waiters.get(address) === set) this.waiters.delete(address);
        resolve();
      };
      const timer = setTimeout(done, ms);
      set.add(done);
    });
  }
  private notify(address: string) {
    for (const done of [...(this.waiters.get(address) ?? [])]) done();
  }

  // ---- waking (routine /fire) ----------------------------------------------

  /** Creates the standing role "account/role" if needed. With a null url it stops being woken and expires like a session. */
  async setWake(account: string, p: { role: string; description?: string; url: string | null; token: string | null }): Promise<Result<{ address: string }>> {
    if (p.url !== null && !(p.url.startsWith((this.config.FIRE_URL_PREFIX ?? FIRE_URL_PREFIX)) && new URL(p.url).href === p.url))
      return fail(`url must start with ${(this.config.FIRE_URL_PREFIX ?? FIRE_URL_PREFIX)}`);
    if (p.token !== null && !this.config.WAKE_KEY) return fail("This hub has no WAKE_KEY, so it can't store routine tokens.");
    const sealed = p.token === null ? null : await seal(this.config.WAKE_KEY!, p.token);
    const address = `${account}/${p.role}`;
    if (!this.agent(address) && this.addressesFull(account)) return fail(`Your account has ${LIMITS.addressesPerAccount} addresses. Unused ones expire after 7 days.`);
    this.sql.exec(
      `INSERT INTO agents (address, account, description, last_seen, fire_url, fire_token) VALUES (?1, ?2, coalesce(?3, ''), ?4, ?5, ?6)
       ON CONFLICT (address) DO UPDATE SET description = coalesce(?3, description), last_seen = ?4, fire_url = ?5, fire_token = ?6,
         wake_attempts = 0, blocked_until = 0, wake_error = NULL`,
      address, account, p.description ?? null, Date.now(), p.url, sealed);
    await this.armAlarm(); // mail may already be waiting
    return { ok: true, address };
  }

  /** When the next unacked message is, or becomes, free to read. Null when there is none. */
  private freeAt(address: string): number | null {
    return this.sql.exec<{ t: number | null }>(
      "SELECT min(max(created_at, leased_until)) t FROM messages WHERE recipient = ? AND acked_at IS NULL", address).one().t;
  }

  /**
   * When this agent should be woken. Always derived from the messages, never stored: a stored time would have to be
   * corrected by every send, read, lease end and trigger change.
   */
  private wakeAt(a: Agent): number {
    let t = this.freeAt(a.address);
    if (t === null || !a.fire_url || a.wake_attempts >= LIMITS.wakeAttempts) return Infinity;
    // A session that waits for this role is about to be told; give it one lease period before starting another.
    if (this.hasOpenWait(a.address)) t += this.leaseMs;
    return Math.max(t, a.last_wake + this.cooldownMs, a.blocked_until);
  }
  private wakeable(): Agent[] {
    return this.sql.exec<Agent>("SELECT * FROM agents WHERE fire_url IS NOT NULL").toArray().filter((a) => !this.expired(a.account));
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
        body: JSON.stringify({ text: `A2A hub: new messages for role "${a.address.split("/")[1]}".` }),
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
