import { env } from "cloudflare:test";
import { it } from "vitest";
import { openKv } from "../src/client.ts";
import { KvU64 } from "../src/codec/kvu64.ts";
import { assert } from "./conformance/harness.ts";
import { cases } from "./conformance/cases/index.ts";

for (const c of cases) {
  it(c.name, async () => {
    await c.fn(openKv(env.KVPORT, crypto.randomUUID()) as never, assert, { KvU64 });
  });
}
