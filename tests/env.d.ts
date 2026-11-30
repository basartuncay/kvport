// Bindings from tests/wrangler.test.jsonc (and examples/shortlinks/worker/wrangler.jsonc: KVPORT only) for `cloudflare:test`'s env.
import type { KvPortDO } from "../src/do.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      KVPORT: DurableObjectNamespace<KvPortDO>;
      KVPORT_Q: DurableObjectNamespace<KvPortDO>;
      KVPORT_W: DurableObjectNamespace<KvPortDO>;
    }
  }
}
