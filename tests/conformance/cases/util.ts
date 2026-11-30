import type { Entry, ListIter } from "../harness.ts";

export const VS = /^[0-9a-f]{20}$/;

export async function collect(it: ListIter): Promise<Entry[]> {
  const out: Entry[] = [];
  for await (const e of it) out.push(e);
  return out;
}

export const keys = (es: Entry[]) => es.map((e) => e.key);
