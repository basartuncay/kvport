import { type AdminEnv, handleAdmin } from "./admin.ts";
export { KvPortDO } from "./do.ts";
export { AtomicOperation, KvListIterator, KvPort, openKv } from "./client.ts";
export type * from "./client.ts";
export { KvU64 } from "./codec/kvu64.ts";
export { cron } from "./cron.ts";
export type { CronContext, CronHandler, CronOptions, CronResult, CronSchedule } from "./cron.ts";

export default {
  async fetch(req: Request, env: AdminEnv): Promise<Response> {
    return (await handleAdmin(req, env)) ?? new Response("Not found", { status: 404 });
  },
};
