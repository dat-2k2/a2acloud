// The admin token: whoever has it controls the hub.
import { sha256 } from "./crypto.ts";
import type { Config } from "./hub.ts";

/** The admin token can create accounts, so a guessable one opens the hub to anybody. */
export const weakAdminToken = (token: string | undefined) => (token?.trim().length ?? 0) < 32 || new Set(token).size < 10;

/** Comparing hashes keeps the time independent of the secret. */
export async function isAdminToken(token: string, c: Config): Promise<boolean> {
  return !weakAdminToken(c.ADMIN_TOKEN) && (await sha256(token.trim())) === (await sha256(c.ADMIN_TOKEN!.trim()));
}
