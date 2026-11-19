const kv = await Deno.openKv();
await kv.set(["user", 1], { name: "ada" }, { expireIn: 60_000 });
const big = new KvU64(5n);
const page = await kv.list({ prefix: ["user"] });
const rows = await kv.getMany([["user", 1]]);
