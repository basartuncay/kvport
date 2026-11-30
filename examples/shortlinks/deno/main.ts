// Deno Deploy entry point: `deno run -A --unstable-kv --unstable-cron main.ts`
import { cleanup, handler, onVisit } from "./app.ts";

const kv = await Deno.openKv();

kv.listenQueue((msg) => onVisit(kv, msg));

Deno.cron("cleanup", { hour: { exact: 3 } }, { backoffSchedule: [60_000] }, async () => {
  const removed = await cleanup(kv);
  console.log(`cleanup: removed ${removed.length} links`);
});

Deno.serve(handler(kv));
