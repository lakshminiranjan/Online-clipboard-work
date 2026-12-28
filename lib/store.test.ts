import { describe, expect, it } from "vitest";
import {
  MemoryClipStore,
  RedisClipStore,
  StoreError,
  type ClipStoreLike,
  type RedisLike,
} from "./store";
import { CHUNK_BYTES, EXPIRY_MS, MAX_PAYLOAD_BYTES } from "./clip";

const SALT = "abcdefghijklmnopqrstuv"; // 22-char base64url
const data = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

const status = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    return (e as StoreError).status;
  }
  throw new Error("expected throw");
};

async function createWithChunks(store: ClipStoreLike, code = "123456", totalBytes = CHUNK_BYTES + 100) {
  const meta = await store.create({
    code,
    saltB64: SALT,
    totalBytes,
    totalChunks: Math.ceil(totalBytes / CHUNK_BYTES),
  });
  await store.putChunk(code, 0, data(CHUNK_BYTES, 1));
  if (meta.totalChunks > 1) await store.putChunk(code, 1, data(totalBytes - CHUNK_BYTES, 2));
  return meta;
}

/** Shared contract suite: both implementations must behave identically. */
function contractSuite(
  name: string,
  make: () => { store: ClipStoreLike; advance: (ms: number) => void },
) {
  describe(name, () => {
    it("creates with 5-minute expiry and incomplete status", async () => {
      const { store } = make();
      const meta = await store.create({ code: "123456", saltB64: SALT, totalBytes: 100, totalChunks: 1 });
      expect(meta.expiresAt - meta.createdAt).toBe(EXPIRY_MS);
      expect(meta.complete).toBe(false);
      expect(meta.claimed).toBe(false);
    });

    it("rejects live code collision with 409, allows reuse after delete", async () => {
      const { store } = make();
      await createWithChunks(store);
      expect(await status(() => createWithChunks(store))).toBe(409);
      await store.delete("123456");
      expect((await createWithChunks(store)).code).toBe("123456");
    });

    it("validates code, salt, sizes and chunk count", async () => {
      const { store } = make();
      const base = { code: "123456", saltB64: SALT, totalBytes: 100, totalChunks: 1 };
      expect(await status(() => store.create({ ...base, code: "12345" }))).toBe(400);
      expect(await status(() => store.create({ ...base, saltB64: "!!" }))).toBe(400);
      expect(
        await status(() => store.create({ ...base, totalBytes: MAX_PAYLOAD_BYTES + 1, totalChunks: 99 })),
      ).toBe(413);
      expect(await status(() => store.create({ ...base, totalChunks: 2 }))).toBe(400);
      expect(await status(() => store.create({ ...base, chunkBytes: 10 }))).toBe(400);
    });

    it("round-trips multi-chunk ciphertext exactly", async () => {
      const { store } = make();
      await createWithChunks(store);
      expect((await store.meta("123456")).complete).toBe(true);
      const { claimToken } = await store.claim("123456");
      expect(await store.getChunk("123456", 0, claimToken)).toEqual(data(CHUNK_BYTES, 1));
      expect(await store.getChunk("123456", 1, claimToken)).toEqual(data(100, 2));
      expect((await store.meta("123456")).downloaded).toBe(true);
    });

    it("rejects wrong-size and out-of-range chunks", async () => {
      const { store } = make();
      await store.create({ code: "123456", saltB64: SALT, totalBytes: 100, totalChunks: 1 });
      expect(await status(() => store.putChunk("123456", 0, data(99)))).toBe(400);
      expect(await status(() => store.putChunk("123456", 1, data(100)))).toBe(400);
      expect(await status(() => store.putChunk("123456", -1, data(100)))).toBe(400);
    });

    it("download requires claim token", async () => {
      const { store } = make();
      await createWithChunks(store);
      expect(await status(() => store.getChunk("123456", 0))).toBe(403);
      expect(await status(() => store.getChunk("123456", 0, "wrong"))).toBe(403);
    });

    it("first claim wins; others get 410; same token may retry", async () => {
      const { store } = make();
      await createWithChunks(store);
      const { claimToken } = await store.claim("123456");
      expect((await store.claim("123456", claimToken)).claimToken).toBe(claimToken);
      expect(await status(() => store.claim("123456"))).toBe(410);
      expect(await status(() => store.claim("123456", "other"))).toBe(410);
      expect((await store.meta("123456")).claimed).toBe(true);
    });

    it("cannot claim while still uploading; uploads close after claim", async () => {
      const { store } = make();
      await store.create({ code: "123456", saltB64: SALT, totalBytes: CHUNK_BYTES + 5, totalChunks: 2 });
      await store.putChunk("123456", 0, data(CHUNK_BYTES));
      expect(await status(() => store.claim("123456"))).toBe(409);
      await store.putChunk("123456", 1, data(5));
      await store.claim("123456");
      expect(await status(() => store.putChunk("123456", 1, data(5)))).toBe(409);
    });

    it("expires exactly at 5 minutes; expired code can be reused", async () => {
      const { store, advance } = make();
      await createWithChunks(store);
      advance(EXPIRY_MS - 1);
      expect((await store.meta("123456")).code).toBe("123456");
      advance(1);
      expect(await status(() => store.meta("123456"))).toBe(404);
      expect((await createWithChunks(store)).complete).toBe(false);
    });

    it("delete wipes immediately; meta/claim/download then 404", async () => {
      const { store } = make();
      await createWithChunks(store);
      const { claimToken } = await store.claim("123456");
      expect(await store.delete("123456")).toBe(true);
      expect(await store.delete("123456")).toBe(false);
      expect(await status(() => store.meta("123456"))).toBe(404);
      expect(await status(() => store.claim("123456", claimToken))).toBe(404);
      expect(await status(() => store.getChunk("123456", 0, claimToken))).toBe(404);
    });

    it("unknown code is 404, malformed code is 400", async () => {
      const { store } = make();
      expect(await status(() => store.meta("999999"))).toBe(404);
      expect(await status(() => store.meta("abc"))).toBe(400);
    });
  });
}

contractSuite("memory clip store", () => {
  let t = 1_000_000;
  return { store: new MemoryClipStore(() => t), advance: (ms) => (t += ms) };
});

// Fake Redis with real NX + PX-expiry semantics and an injected clock.
class FakeRedis implements RedisLike {
  private strings = new Map<string, { value: string; expiresAt: number }>();
  private sets = new Map<string, { members: Set<string>; expiresAt: number }>();
  constructor(private now: () => number) {}

  private liveString(key: string) {
    const e = this.strings.get(key);
    if (e && this.now() >= e.expiresAt) this.strings.delete(key);
    return this.strings.get(key);
  }
  private liveSet(key: string) {
    const e = this.sets.get(key);
    if (e && this.now() >= e.expiresAt) this.sets.delete(key);
    return this.sets.get(key);
  }
  async get(key: string) {
    return this.liveString(key)?.value ?? null;
  }
  async set(key: string, value: string, opts: { nx?: boolean; px: number }) {
    if (opts.nx && this.liveString(key)) return null;
    this.strings.set(key, { value, expiresAt: this.now() + opts.px });
    return "OK";
  }
  async del(keys: string[]) {
    let n = 0;
    for (const k of keys) {
      if (this.liveString(k) && this.strings.delete(k)) n++;
      if (this.liveSet(k) && this.sets.delete(k)) n++;
    }
    return n;
  }
  async sAdd(key: string, member: string) {
    const e = this.liveSet(key) ?? { members: new Set<string>(), expiresAt: Infinity };
    const before = e.members.size;
    e.members.add(member);
    this.sets.set(key, e);
    return e.members.size - before;
  }
  async sCard(key: string) {
    return this.liveSet(key)?.members.size ?? 0;
  }
  async pExpire(key: string, px: number) {
    const s = this.liveString(key);
    if (s) s.expiresAt = this.now() + px;
    const set = this.liveSet(key);
    if (set) set.expiresAt = this.now() + px;
    return Boolean(s || set);
  }
  async exists(key: string) {
    return Boolean(this.liveString(key) || this.liveSet(key));
  }
  /** Test helper: all live keys. */
  keys(): string[] {
    return [...this.strings.keys(), ...this.sets.keys()].filter(
      (k) => this.liveString(k) || this.liveSet(k),
    );
  }
}

contractSuite("redis clip store (fake client)", () => {
  let t = 1_000_000;
  const fake = new FakeRedis(() => t);
  return { store: new RedisClipStore(async () => fake, () => t), advance: (ms) => (t += ms) };
});

describe("redis key layout + TTL", () => {
  it("namespaces keys clip:<code>:* and every key dies at expiry", async () => {
    let t = 1_000_000;
    const fake = new FakeRedis(() => t);
    const store = new RedisClipStore(async () => fake, () => t);
    await createWithChunks(store);
    const { claimToken } = await store.claim("123456");
    await store.getChunk("123456", 0, claimToken);
    expect(fake.keys().sort()).toEqual(
      [
        "clip:123456:chunk:0",
        "clip:123456:chunk:1",
        "clip:123456:claim",
        "clip:123456:fetched",
        "clip:123456:meta",
        "clip:123456:uploaded",
      ].sort(),
    );
    t += EXPIRY_MS; // TTL aligned to clip expiry: nothing outlives meta
    expect(fake.keys()).toEqual([]);
    expect(await status(() => store.meta("123456"))).toBe(404);
  });

  it("delete removes every key for the code", async () => {
    let t = 1_000_000;
    const fake = new FakeRedis(() => t);
    const store = new RedisClipStore(async () => fake, () => t);
    await createWithChunks(store);
    await store.claim("123456");
    expect(await store.delete("123456")).toBe(true);
    expect(fake.keys()).toEqual([]);
  });
});
