// The hub on Cloudflare: one Durable Object holds the data, and the Worker passes every request to it.
import { DurableObject } from "cloudflare:workers";
import { handle } from "./http.ts";
import { type Config, HubCore } from "./hub.ts";

type Env = Cloudflare.Env & Config;

export class Hub extends DurableObject<Env> {
  private core: HubCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new HubCore({
      sql: ctx.storage.sql,
      transaction: (run) => ctx.storage.transactionSync(run),
      schedule: (at) => (at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at)),
    }, env);
  }

  fetch(req: Request): Promise<Response> {
    return handle(req, this.core, this.env);
  }
  alarm(): Promise<void> {
    return this.core.tick();
  }
}

export default {
  fetch: (req, env) => env.HUB.getByName("main").fetch(req),
} satisfies ExportedHandler<Env>;
