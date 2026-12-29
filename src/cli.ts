#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

// Manages accounts on a running hub. Uses ADMIN_TOKEN, and HUB_URL if the hub is not on this machine.
const { ADMIN_TOKEN, GITHUB_API_URL = "https://api.github.com", PORT = "8787", HUB_URL = `http://127.0.0.1:${PORT}` } = process.env;
const usage = `Usage:
  node src/cli.ts list
  node src/cli.ts add <name> [--days 90]       create an account and show its token once
  node src/cli.ts replace <name> [--days 90]   give an account a new token; all its keys so far stop at once
  node src/cli.ts allow <name> <github-user>   let a GitHub user sign in as this account, which is created if needed; --yes doesn't ask
  node src/cli.ts disallow <name>              end the sign-ins of an account at once, and the keys it made on its page
  node src/cli.ts remove <name>                delete an account and every conversation it took part in`;

async function call(method: string, body?: object, path = "accounts") {
  const res = await fetch(`${HUB_URL}/admin/${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: body && JSON.stringify(body) })
    .catch(() => fail(`No hub answers at ${HUB_URL}. Is it running?`));
  const out = await res.json() as Record<string, unknown>;
  return res.ok ? out : fail(res.status === 403 ? "The hub refused this ADMIN_TOKEN. It must be the same as the hub's, and at least 32 characters." : String(out.error));
}
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (!ADMIN_TOKEN) fail("Set ADMIN_TOKEN to the hub's admin token.");
// Strict: a mistyped --days must not silently create a token that never ends.
const { command, name, user, days, yes } = (() => {
  try {
    const { values, positionals: [command, name, user, ...more] } = parseArgs({ args: process.argv.slice(2), options: { days: { type: "string" }, yes: { type: "boolean" } }, allowPositionals: true });
    const days = values.days === undefined ? null : Number(values.days);
    if (more.length || (user !== undefined) !== (command === "allow") || (days !== null && command !== "add" && command !== "replace") || (values.yes && command !== "allow") || (days !== null && (!Number.isInteger(days) || days < 1))) throw new Error();
    return { command, name, user, days, yes: values.yes };
  } catch {
    return fail(usage);
  }
})();
const accounts = async () => (await call("GET")) as unknown as { name: string; keys: number; sign_ins: number }[];

if (command === "list" && !name) console.table(await accounts());
else if ((command === "add" || command === "replace") && name) {
  const account = (await accounts()).find((a) => a.name === name);
  // Somebody who only signs in with GitHub has no token yet.
  if (command === "add" ? account?.keys : !account) fail(account ? `${name} already exists. Use "replace" to give it a new token.` : `There is no account ${name}. Use "add".`);
  const { token, expires_at } = await call("POST", { name, days });
  console.log(`Token for ${name}, shown only once${expires_at ? `, valid until ${new Date(expires_at as number).toISOString().slice(0, 10)}` : ""}:\n\n${token}\n`);
  if ((await accounts()).find((a) => a.name === name)?.sign_ins) console.log(`Its connected apps go on. "disallow" ends them.`);
} else if (command === "remove" && name) {
  const { removed } = await call("DELETE", { name });
  if (!removed) fail(`There is no account ${name}.`);
  console.log(`Removed ${name}.`);
} else if (command === "allow" && name && user) {
  // GitHub usernames can change hands. The number behind one never does.
  const res = await fetch(`${GITHUB_API_URL}/users/${encodeURIComponent(user)}`, { headers: { "user-agent": "a2acloud" } }).catch(() => fail("GitHub does not answer."));
  if (!res.ok) fail(res.status === 404 ? `There is no GitHub user ${user}.` : `GitHub answered with status ${res.status}. Try again later.`);
  const { id, login, type, name: shown } = await res.json() as { id: number; login: string; type: string; name: string | null };
  if (type !== "User") fail(`${login} is not a person on GitHub.`);
  const realName = shown?.replace(/\p{C}/gu, ""); // people choose it, and it goes to a terminal
  console.log(`${login}${realName ? `, ${realName}` : ""}, GitHub ID ${id}, https://github.com/${login}`);
  if (!yes) {
    if (!process.stdin.isTTY) fail("Nobody is there to confirm this. Use --yes if it is the right person.");
    const ask = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await ask.question(`Let this person sign in as ${name}? [y/N] `);
    ask.close();
    if (!/^y(es)?$/i.test(answer.trim())) fail("Nothing was changed.");
  }
  await call("PUT", { name, id, login }, "github");
  console.log(`${login} can now sign in as ${name}.`);
} else if (command === "disallow" && name) {
  const { removed, has_token } = await call("DELETE", { name }, "github");
  if (!removed) fail(`Nobody signs in with GitHub as ${name}.`);
  console.log(`Nobody can sign in as ${name} any more.${has_token ? ` Its token still works. "remove" ends both.` : ""}`);
} else fail(usage);
