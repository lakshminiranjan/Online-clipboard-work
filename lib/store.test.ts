import { describe, expect, it } from "vitest";
import { ClipStore, StoreError } from "./store";
import { CHUNK_BYTES, EXPIRY_MS, MAX_PAYLOAD_BYTES } from "./clip";

const SALT = "abcdefghijklmnopqrstuv"; // 22-char base64url
const data = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

function makeStore(start = 1_000_000) {
  let t = start;
  return { store: new ClipStore(() => t), advance: (ms: number) => (t += ms) };
}

function createWithChunks(store: ClipStore, code = "123456", totalBytes = CHUNK_BYTES + 100) {
  const meta = store.create({
    code,
    saltB64: SALT,
    totalBytes,
    totalChunks: Math.ceil(totalBytes / CHUNK_BYTES),
  });
  store.putChunk(code, 0, data(CHUNK_BYTES, 1));
  if (meta.totalChunks > 1) store.putChunk(code, 1, data(totalBytes - CHUNK_BYTES, 2));
  return meta;
}

const status = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as StoreError).status;
  }
  throw new Error("expected throw");
};

describe("clip store create + collision", () => {
  it("creates with 5-minute expiry and incomplete status", () => {
    const { store } = makeStore();
    const meta = store.create({ code: "123456", saltB64: SALT, totalBytes: 100, totalChunks: 1 });
    expect(meta.expiresAt - meta.createdAt).toBe(EXPIRY_MS);
    expect(meta.complete).toBe(false);
    expect(meta.claimed).toBe(false);
  });
  it("rejects live code collision with 409, allows reuse after delete", () => {
    const { store } = makeStore();
    createWithChunks(store);
    expect(status(() => createWithChunks(store))).toBe(409);
    store.delete("123456");
    expect(createWithChunks(store).code).toBe("123456");
  });
  it("validates code, salt, sizes and chunk count", () => {
    const { store } = makeStore();
    const base = { code: "123456", saltB64: SALT, totalBytes: 100, totalChunks: 1 };
    expect(status(() => store.create({ ...base, code: "12345" }))).toBe(400);
    expect(status(() => store.create({ ...base, saltB64: "!!" }))).toBe(400);
    expect(status(() => store.create({ ...base, totalBytes: MAX_PAYLOAD_BYTES + 1, totalChunks: 99 }))).toBe(413);
    expect(status(() => store.create({ ...base, totalChunks: 2 }))).toBe(400);
    expect(status(() => store.create({ ...base, chunkBytes: 10 }))).toBe(400);
  });
});

describe("chunk upload/download round-trip", () => {
  it("round-trips multi-chunk ciphertext exactly", () => {
    const { store } = makeStore();
    createWithChunks(store);
    expect(store.meta("123456").complete).toBe(true);
    const { claimToken } = store.claim("123456");
    expect(store.getChunk("123456", 0, claimToken)).toEqual(data(CHUNK_BYTES, 1));
    expect(store.getChunk("123456", 1, claimToken)).toEqual(data(100, 2));
    expect(store.meta("123456").downloaded).toBe(true);
  });
  it("rejects wrong-size and out-of-range chunks", () => {
    const { store } = makeStore();
    store.create({ code: "123456", saltB64: SALT, totalBytes: 100, totalChunks: 1 });
    expect(status(() => store.putChunk("123456", 0, data(99)))).toBe(400);
    expect(status(() => store.putChunk("123456", 1, data(100)))).toBe(400);
    expect(status(() => store.putChunk("123456", -1, data(100)))).toBe(400);
  });
  it("download requires claim token", () => {
    const { store } = makeStore();
    createWithChunks(store);
    expect(status(() => store.getChunk("123456", 0))).toBe(403);
    expect(status(() => store.getChunk("123456", 0, "wrong"))).toBe(403);
  });
});

describe("first-receiver claim lock", () => {
  it("first claim wins; others get 410; same token may retry", () => {
    const { store } = makeStore();
    createWithChunks(store);
    const { claimToken } = store.claim("123456");
    expect(store.claim("123456", claimToken).claimToken).toBe(claimToken);
    expect(status(() => store.claim("123456"))).toBe(410);
    expect(status(() => store.claim("123456", "other"))).toBe(410);
    expect(store.meta("123456").claimed).toBe(true);
  });
  it("cannot claim while still uploading; uploads close after claim", () => {
    const { store } = makeStore();
    store.create({ code: "123456", saltB64: SALT, totalBytes: CHUNK_BYTES + 5, totalChunks: 2 });
    store.putChunk("123456", 0, data(CHUNK_BYTES));
    expect(status(() => store.claim("123456"))).toBe(409);
    store.putChunk("123456", 1, data(5));
    store.claim("123456");
    expect(status(() => store.putChunk("123456", 1, data(5)))).toBe(409);
  });
});

describe("expiry and delete", () => {
  it("expires exactly at 5 minutes on every access path", () => {
    const { store, advance } = makeStore();
    createWithChunks(store);
    advance(EXPIRY_MS - 1);
    expect(store.meta("123456").code).toBe("123456");
    advance(1);
    expect(status(() => store.meta("123456"))).toBe(404);
    expect(store.size).toBe(0);
  });
  it("expired code can be reused for a new clip", () => {
    const { store, advance } = makeStore();
    createWithChunks(store);
    advance(EXPIRY_MS);
    expect(createWithChunks(store).complete).toBe(false);
  });
  it("delete wipes immediately; meta/claim/download then 404", () => {
    const { store } = makeStore();
    createWithChunks(store);
    const { claimToken } = store.claim("123456");
    expect(store.delete("123456")).toBe(true);
    expect(store.delete("123456")).toBe(false);
    expect(status(() => store.meta("123456"))).toBe(404);
    expect(status(() => store.claim("123456", claimToken))).toBe(404);
    expect(status(() => store.getChunk("123456", 0, claimToken))).toBe(404);
  });
  it("unknown code is 404, malformed code is 400", () => {
    const { store } = makeStore();
    expect(status(() => store.meta("999999"))).toBe(404);
    expect(status(() => store.meta("abc"))).toBe(400);
  });
});
