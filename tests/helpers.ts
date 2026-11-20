import { runInDurableObject } from "cloudflare:test";
import type { KvPortDO } from "../src/do.ts";

/** runInDurableObject with the instance typed: TS cannot infer the class from a DurableObjectStub<KvPortDO>. */
export const inDO = <R>(stub: DurableObjectStub<KvPortDO>, cb: (inst: KvPortDO, state: DurableObjectState) => R | Promise<R>) =>
  runInDurableObject<KvPortDO, R>(stub, cb);
