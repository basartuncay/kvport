export async function bump(kv: Deno.Kv, id: string) {
  const res = await kv.atomic()
    .check({ key: ["user", id], versionstamp: null })
    .sum(["count"], 1n)
    .commit();
  const stats = Math.max(res.ok ? 1 : 0, 0);
  const lowest = Math.min(1, 2);
  const far = Math.min(1, 3);
  return res;
}
