// shortcut: JSON key encoding and MAX(vs)+1 versionstamps, P1/P2 replace them.
type Stub = {
  get(k: ArrayBuffer): Promise<{ v: string; vs: number } | null>;
  set(k: ArrayBuffer, v: string): Promise<number>;
};

const enc = (key: unknown): ArrayBuffer =>
  new TextEncoder().encode(JSON.stringify(key)).buffer as ArrayBuffer;
const stamp = (vs: number) => vs.toString(16).padStart(20, "0");

export class KvPortClient {
  constructor(private stub: Stub) {}

  async get(key: unknown) {
    const r = await this.stub.get(enc(key));
    return r
      ? { key, value: JSON.parse(r.v), versionstamp: stamp(r.vs) }
      : { key, value: null, versionstamp: null };
  }

  async set(key: unknown, value: unknown) {
    const vs = await this.stub.set(enc(key), JSON.stringify(value));
    return { ok: true as const, versionstamp: stamp(vs) };
  }
}
