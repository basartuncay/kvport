// Usage: deno run -A --unstable-kv scripts/seed.ts <kv-path> [count=5000]
const [path, n = "5000"] = Deno.args;
if (!path) throw new Error("usage: seed.ts <kv-path> [count]");
const count = Number(n);
const kv = await Deno.openKv(path);
const bytes = (len: number, s: number) => Uint8Array.from({ length: len }, (_, i) => (i * 31 + s) & 255);
const day = 24 * 3600 * 1000;
for (let i = 0; i < count; i += 100) {
  const op = kv.atomic();
  for (let j = i; j < Math.min(i + 100, count); j++) {
    const key: Deno.KvKey = [["users", "posts", "blobs", "mix"][j % 4], j, j % 2 === 0, BigInt(j) * 1000n, bytes(4, j)];
    const values: unknown[] = [
      `str-${j}`,
      j,
      j * 1.5,
      BigInt(j) ** 3n,
      j % 2 === 0,
      null,
      undefined,
      new Deno.KvU64(BigInt(j)),
      new Date(1_700_000_000_000 + j * 1000),
      new Map<unknown, unknown>([["a", j], [j, new Set([1, 2, j])]]),
      new Set(["x", j]),
      { nested: { arr: [j, "s", new Date(0)], u: bytes(8, j) } },
      bytes(1024, j),
    ];
    op.set(key, values[j % values.length], j % 50 === 0 ? { expireIn: 365 * day } : undefined);
  }
  const r = await op.commit();
  if (!r.ok) throw new Error("seed commit failed");
}
kv.close();
console.error(`seeded ${count} entries into ${path}`);
