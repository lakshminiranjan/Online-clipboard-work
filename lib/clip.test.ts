import { describe, expect, it } from "vitest";
import {
  MAX_CHARS,
  EXPIRY_MS,
  CHUNK_BYTES,
  validateText,
  msRemaining,
  isExpired,
  formatCountdown,
  encryptText,
  decryptPayload,
  chunkBytes,
  joinChunks,
  buildShareLink,
  parseShareLink,
  shortCode,
} from "./clip";

describe("2M character limit", () => {
  it("accepts exactly 2,000,000 characters", () => {
    expect(validateText("a".repeat(MAX_CHARS)).ok).toBe(true);
  });
  it("rejects 2,000,001 characters", () => {
    const r = validateText("a".repeat(MAX_CHARS + 1));
    expect(r.ok).toBe(false);
  });
  it("rejects empty text", () => {
    expect(validateText("").ok).toBe(false);
  });
});

describe("5 minute expiry", () => {
  it("is not expired just before 5 minutes", () => {
    expect(isExpired(1_000_000, 1_000_000 + EXPIRY_MS - 1)).toBe(false);
  });
  it("is expired at exactly 5 minutes", () => {
    expect(isExpired(1_000_000, 1_000_000 + EXPIRY_MS)).toBe(true);
  });
  it("remaining never goes negative", () => {
    expect(msRemaining(0, EXPIRY_MS + 999_999)).toBe(0);
  });
  it("formats countdown as m:ss", () => {
    expect(formatCountdown(5 * 60 * 1000)).toBe("5:00");
    expect(formatCountdown(61_000)).toBe("1:01");
    expect(formatCountdown(0)).toBe("0:00");
  });
});

describe("AES-GCM crypto round-trip", () => {
  it("encrypts and decrypts unicode text", async () => {
    const text = "Hello 🌍 — రహస్యం secret\nline 2";
    const { keyB64, payload } = await encryptText(text);
    expect(keyB64).not.toContain("+");
    expect(keyB64).not.toContain("/");
    expect(await decryptPayload(keyB64, payload)).toBe(text);
  });
  it("ciphertext does not contain the plaintext", async () => {
    const { payload } = await encryptText("TOPSECRETPLAINTEXT");
    expect(new TextDecoder().decode(payload)).not.toContain("TOPSECRETPLAINTEXT");
  });
  it("wrong key fails to decrypt", async () => {
    const a = await encryptText("hello");
    const b = await encryptText("other");
    await expect(decryptPayload(b.keyB64, a.payload)).rejects.toThrow();
  });
  it("tampered ciphertext fails (GCM auth)", async () => {
    const { keyB64, payload } = await encryptText("hello world");
    const tampered = new Uint8Array(payload);
    tampered[tampered.length - 1] ^= 0xff;
    await expect(decryptPayload(keyB64, tampered)).rejects.toThrow();
  });
  it("handles a large 2M character payload", async () => {
    const text = "x".repeat(MAX_CHARS);
    const { keyB64, payload } = await encryptText(text);
    const out = await decryptPayload(keyB64, payload);
    expect(out.length).toBe(MAX_CHARS);
  });
});

describe("chunking", () => {
  it("splits into 16KB chunks and rejoins exactly", () => {
    const data = new Uint8Array(CHUNK_BYTES * 3 + 123);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    const chunks = chunkBytes(data);
    expect(chunks.length).toBe(4);
    expect(chunks[0].length).toBe(CHUNK_BYTES);
    expect(joinChunks(chunks, data.length)).toEqual(data);
  });
  it("handles empty and exact-multiple sizes", () => {
    expect(chunkBytes(new Uint8Array(0)).length).toBe(1);
    expect(chunkBytes(new Uint8Array(CHUNK_BYTES * 2)).length).toBe(2);
  });
  it("joinChunks throws on incomplete transfer", () => {
    expect(() => joinChunks([new Uint8Array(10)], 20)).toThrow(/Incomplete/);
  });
});

describe("share link", () => {
  it("round-trips peer id, key and timestamp via the fragment", async () => {
    const { keyB64 } = await encryptText("hi");
    const link = buildShareLink("https://example.com", "peer-abc-123", keyB64, 1700000000000);
    expect(link).toContain("/#");
    const parsed = parseShareLink(new URL(link).hash);
    expect(parsed).toEqual({ peerId: "peer-abc-123", keyB64, createdAt: 1700000000000 });
  });
  it("rejects incomplete links", () => {
    expect("error" in parseShareLink("#p=only-peer")).toBe(true);
    expect("error" in parseShareLink("")).toBe(true);
  });
  it("short code is 6 uppercase alphanumerics", () => {
    expect(shortCode("ab-cd-ef-gh")).toBe("ABCDEF");
  });
});
