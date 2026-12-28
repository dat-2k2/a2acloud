#!/usr/bin/env node
import { parseArgs } from "node:util";

// Manages accounts on a running hub. Uses ADMIN_TOKEN, and HUB_URL if the hub is not on this machine.
const { ADMIN_TOKEN, PORT = "8787", HUB_URL = `http://127.0.0.1:${PORT}` } = process.env;
const usage = `Usage:
  node src/cli.ts list
  node src/cli.ts add <name> [--days 90]       create an account and show its token once
  node src/cli.ts replace <name> [--days 90]   give an account a new token; the old one stops at once
  node src/cli.ts remove <name>                delete an account and every conversation it took part in`;

async function call(method: string, body?: object) {
  const res = await fetch(`${HUB_URL}/admin/accounts`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: body && JSON.stringify(body) })
    .catch(() => fail(`No hub answers at ${HUB_URL}. Is it running?`));
  const out = await res.json() as Record<string, unknown>;
  return res.ok ? out : fail(res.status === 403 ? "The hub refused this ADMIN_TOKEN." : String(out.error));
}
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (!ADMIN_TOKEN) fail("Set ADMIN_TOKEN to the hub's admin token.");
// Strict: a mistyped --days must not silently create a token that never ends.
const { command, name, days } = (() => {
  try {
    const { values, positionals: [command, name, ...more] } = parseArgs({ args: process.argv.slice(2), options: { days: { type: "string" } }, allowPositionals: true });
    const days = values.days === undefined ? null : Number(values.days);
    if (more.length || (days !== null && (!Number.isInteger(days) || days < 1))) throw new Error();
    return { command, name, days };
  } catch {
    return fail(usage);
  }
})();
const accounts = async () => (await call("GET")) as unknown as { name: string }[];

if (command === "list" && !name) console.table(await accounts());
else if ((command === "add" || command === "replace") && name) {
  const exists = (await accounts()).some((a) => a.name === name);
  if (exists !== (command === "replace")) fail(exists ? `${name} already exists. Use "replace" to give it a new token.` : `There is no account ${name}. Use "add".`);
  const { token, expires_at } = await call("POST", { name, days });
  console.log(`Token for ${name}, shown only once${expires_at ? `, valid until ${new Date(expires_at as number).toISOString().slice(0, 10)}` : ""}:\n\n${token}\n`);
} else if (command === "remove" && name) {
  const { removed } = await call("DELETE", { name });
  if (!removed) fail(`There is no account ${name}.`);
  console.log(`Removed ${name}.`);
} else fail(usage);
