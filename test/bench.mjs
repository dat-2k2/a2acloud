// Time from send() starting to a waiting session holding the message. Local only: excludes internet latency.
import { startHub, until } from "./harness.mjs";
const hub = await startHub({ port: 18792 });
const [a, b] = await Promise.all((await Promise.all(["a", "b"].map(hub.account))).map(hub.session));
const [from, to] = [(await a.call("register", { name: "s", description: "s" })).address, (await b.call("register", { name: "r", description: "r" })).address];
const ms = [];
for (let i = 0; i < 50; i++) {
  const w = b.call("wait_for_message", { as: to }).then((r) => [performance.now(), r]);
  await until(async () => (await a.call("list_agents")).find((x) => x.address === to).reachable === "now");
  const t = performance.now();
  a.call("send", { as: from, to, body: "x" });
  const [end, r] = await w; ms.push(end - t);
  await b.call("ack", { as: to, message_ids: r.messages.map((m) => m.message_id) });
}
ms.sort((x, y) => x - y);
console.log(`n=50 p50=${ms[24].toFixed(1)}ms p95=${ms[47].toFixed(1)}ms max=${ms[49].toFixed(1)}ms`);
await a.close(); await b.close(); await hub.close();
