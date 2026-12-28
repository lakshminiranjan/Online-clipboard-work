import { describe, expect, it } from "vitest";
import {
  MAX_CHARS,
  EXPIRY_MS,
  CHUNK_BYTES,
  validateText,
  msRemaining,
  isExpired,
  formatCountdown,
  generateCode,
  normalizeCode,
  isValidCode,
  peerIdForCode,
  ReceiverLock,
  encryptTextWithCode,
  decryptPayloadWithCode,
  chunkBytes,
  joinChunks,
  buildShareLink,
  parseShareLink,
} from "./clip";

describe("2M character limit", () => {
  it("accepts exactly 2,000,000 characters", () => {
    expect(validateText("a".repeat(MAX_CHARS)).ok).toBe(true);
  });
  it("rejects 2,000,001 characters", () => {
    expect(validateText("a".repeat(MAX_CHARS + 1)).ok).toBe(false);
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

describe("6-digit code", () => {
  it("always generates exactly 6 digits", () => {
    for (let i = 0; i < 200; i++) expect(generateCode()).toMatch(/^\d{6}$/);
  });
  it("validates and normalizes codes", () => {
    expect(isValidCode("123456")).toBe(true);
    expect(isValidCode("012345")).toBe(true);
    expect(isValidCode("123 456")).toBe(true);
    expect(isValidCode("12345")).toBe(false);
    expect(isValidCode("1234567")).toBe(false);
    expect(isValidCode("abcdef")).toBe(false);
    expect(normalizeCode("123-456")).toBe("123456");
  });
  it("peer id is deterministic from the code", () => {
    expect(peerIdForCode("123456")).toBe(peerIdForCode("123 456"));
    expect(peerIdForCode("123456")).not.toBe(peerIdForCode("123457"));
  });
});

describe("first-receiver lock", () => {
  it("accepts only the first receiver", () => {
    const lock = new ReceiverLock();
    const a = {};
    const b = {};
    expect(lock.tryAcquire(a)).toBe(true);
    expect(lock.tryAcquire(b)).toBe(false);
    expect(lock.locked).toBe(true);
  });
  it("release by the holder frees the lock; others cannot release", () => {
    const lock = new ReceiverLock();
    const a = {};
    const b = {};
    lock.tryAcquire(a);
    lock.release(b);
    expect(lock.locked).toBe(true);
    lock.release(a);
    expect(lock.tryAcquire(b)).toBe(true);
  });
});

describe("code-derived AES-GCM crypto", () => {
  it("encrypts and decrypts unicode text with the same code + salt", async () => {
    const text = "Hello 🌍 — రహస్యం secret\nline 2";
    const { saltB64, payload } = await encryptTextWithCode(text, "482913");
    expect(await decryptPayloadWithCode("482913", saltB64, payload)).toBe(text);
  });
  it("wrong code fails to decrypt", async () => {
    const { saltB64, payload } = await encryptTextWithCode("hello", "111111");
    await expect(decryptPayloadWithCode("222222", saltB64, payload)).rejects.toThrow();
  });
  it("same code with a different salt fails (salt is per-clip)", async () => {
    const a = await encryptTextWithCode("hello", "111111");
    const b = await encryptTextWithCode("hello", "111111");
    expect(a.saltB64).not.toBe(b.saltB64);
    await expect(decryptPayloadWithCode("111111", b.saltB64, a.payload)).rejects.toThrow();
  });
  it("ciphertext does not contain the plaintext", async () => {
    const { payload } = await encryptTextWithCode("TOPSECRETPLAINTEXT", "123456");
    expect(new TextDecoder().decode(payload)).not.toContain("TOPSECRETPLAINTEXT");
  });
  it("tampered ciphertext fails (GCM auth)", async () => {
    const { saltB64, payload } = await encryptTextWithCode("hello world", "123456");
    const tampered = new Uint8Array(payload);
    tampered[tampered.length - 1] ^= 0xff;
    await expect(decryptPayloadWithCode("123456", saltB64, tampered)).rejects.toThrow();
  });
  it("rejects non-6-digit codes", async () => {
    await expect(encryptTextWithCode("hi", "12345")).rejects.toThrow(/6 digits/);
  });
  it("handles a large 2M character payload", async () => {
    const text = "x".repeat(MAX_CHARS);
    const { saltB64, payload } = await encryptTextWithCode(text, "999999");
    const out = await decryptPayloadWithCode("999999", saltB64, payload);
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

describe("optional share link", () => {
  it("carries only the code in the fragment and round-trips", () => {
    const link = buildShareLink("https://example.com", "123456");
    expect(link).toBe("https://example.com/#c=123456");
    expect(parseShareLink(new URL(link).hash)).toEqual({ code: "123456" });
  });
  it("rejects links without a valid code", () => {
    expect("error" in parseShareLink("#c=123")).toBe(true);
    expect("error" in parseShareLink("")).toBe(true);
  });
});
