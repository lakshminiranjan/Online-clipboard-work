/**
 * Core logic for Online Clipboard.
 *
 * Privacy model:
 * - Plaintext never leaves the sender's browser unencrypted.
 * - AES-GCM 256-bit key is generated in the browser and placed ONLY in the
 *   share link's URL fragment (#k=...). Fragments are never sent to servers.
 * - Encrypted bytes travel peer-to-peer over a WebRTC data channel
 *   (PeerJS public broker is used for connection signaling only).
 * - Nothing is stored in any backend, database, localStorage or cookies.
 */

export const MAX_CHARS = 2_000_000;
export const EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
export const CHUNK_BYTES = 16 * 1024; // 16 KB per data-channel message

/** Validate text length against the 2,000,000 character limit. */
export function validateText(text: string): { ok: true } | { ok: false; error: string } {
  if (text.length === 0) return { ok: false, error: "Paste some text first." };
  if (text.length > MAX_CHARS) {
    return {
      ok: false,
      error: `Too long: ${text.length.toLocaleString()} characters. Limit is ${MAX_CHARS.toLocaleString()}.`,
    };
  }
  return { ok: true };
}

/** Milliseconds remaining until expiry (never negative). */
export function msRemaining(createdAt: number, now: number = Date.now()): number {
  return Math.max(0, createdAt + EXPIRY_MS - now);
}

export function isExpired(createdAt: number, now: number = Date.now()): boolean {
  return msRemaining(createdAt, now) <= 0;
}

/** Format ms as m:ss for the countdown. */
export function formatCountdown(ms: number): string {
  const totalSec = Math.ceil(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// ---------- base64url helpers (URL-fragment safe) ----------

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- AES-GCM encryption (Web Crypto) ----------

export interface EncryptedClip {
  /** base64url raw AES key — goes in the link fragment only */
  keyB64: string;
  /** IV (12 bytes) + ciphertext, as one byte array */
  payload: Uint8Array;
}

export async function encryptText(text: string): Promise<EncryptedClip> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(text);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext),
  );
  const payload = new Uint8Array(iv.length + cipher.length);
  payload.set(iv, 0);
  payload.set(cipher, iv.length);
  const rawKey = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  return { keyB64: bytesToBase64Url(rawKey), payload };
}

export async function decryptPayload(keyB64: string, payload: Uint8Array): Promise<string> {
  const rawKey = base64UrlToBytes(keyB64);
  if (rawKey.length !== 32) throw new Error("Invalid key in link.");
  const key = await crypto.subtle.importKey("raw", rawKey as BufferSource, "AES-GCM", false, [
    "decrypt",
  ]);
  const iv = payload.subarray(0, 12);
  const cipher = payload.subarray(12);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    cipher as BufferSource,
  );
  return new TextDecoder().decode(plain);
}

// ---------- chunking for the WebRTC data channel ----------

export function chunkBytes(data: Uint8Array, size: number = CHUNK_BYTES): Uint8Array[] {
  if (size <= 0) throw new Error("Chunk size must be positive.");
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < data.length; i += size) {
    chunks.push(data.subarray(i, Math.min(i + size, data.length)));
  }
  return chunks.length ? chunks : [new Uint8Array(0)];
}

export function joinChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  if (offset !== totalBytes) {
    throw new Error(`Incomplete transfer: got ${offset} of ${totalBytes} bytes.`);
  }
  return out;
}

// ---------- share link ----------

/** Build the share link. Key + expiry live in the fragment — never sent to a server. */
export function buildShareLink(origin: string, peerId: string, keyB64: string, createdAt: number): string {
  const params = new URLSearchParams({ k: keyB64, t: String(createdAt) });
  return `${origin}/#${params.toString()}&p=${encodeURIComponent(peerId)}`;
}

export interface ParsedShareLink {
  peerId: string;
  keyB64: string;
  createdAt: number;
}

export function parseShareLink(hash: string): ParsedShareLink | { error: string } {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const peerId = params.get("p");
  const keyB64 = params.get("k");
  const t = Number(params.get("t"));
  if (!peerId || !keyB64 || !Number.isFinite(t) || t <= 0) {
    return { error: "This link is incomplete or damaged. Ask the sender for a fresh link." };
  }
  return { peerId, keyB64, createdAt: t };
}

/** Short human code derived from the peer id, for verbal confirmation. */
export function shortCode(peerId: string): string {
  return peerId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6).toUpperCase();
}
