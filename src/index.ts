export { KvPortDO } from "./do.ts";
export { AtomicOperation, KvListIterator, KvPort, openKv } from "./client.ts";
export type * from "./client.ts";
export { KvU64 } from "./codec/kvu64.ts";

export default {
  fetch(): Response {
    return new Response("not found", { status: 404 });
  },
};
