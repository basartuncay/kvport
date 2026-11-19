import { env } from "cloudflare:test";
import { it } from "vitest";
import { KvPortClient } from "../src/client.ts";
import { assert } from "./conformance/harness.ts";
import { cases } from "./conformance/cases/index.ts";

// placeholder until the shim exports KvU64
class KvU64 {
  constructor(readonly value: bigint) {}
}

for (const c of cases) {
  it(c.name, async () => {
    const stub = env.KVPORT.get(env.KVPORT.idFromName(crypto.randomUUID()));
    await c.fn(new KvPortClient(stub as never) as never, assert, { KvU64 });
  });
}
