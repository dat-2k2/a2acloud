// The admin token: whoever has it controls the hub.
import { sha256 } from "./crypto.ts";
import type { Config } from "./hub.ts";
import { limiter } from "./pages.ts";

const WRONG = 10; // attempts for each network in 10 minutes, on the owner's page and for scripts together
const wrong = limiter();

/** The admin token can create accounts, so a guessable one opens the hub to anybody. */
export const weakAdminToken = (token: string | undefined) => (token?.trim().length ?? 0) < 32 || new Set(token).size < 10;

/** "wait" after too many wrong attempts, also with the right token. */
export async function checkAdminToken(token: string, c: Config, from: string): Promise<"right" | "wrong" | "wait"> {
  if (weakAdminToken(c.ADMIN_TOKEN)) return "wrong";
  // Counted first, so that many at the same time don't get past the limit.
  if (wrong.add(from) > WRONG) return "wait";
  // Comparing hashes keeps the time independent of the secret.
  if ((await sha256(token.trim())) !== (await sha256(c.ADMIN_TOKEN!.trim()))) return "wrong";
  wrong.undo(from);
  return "right";
}
