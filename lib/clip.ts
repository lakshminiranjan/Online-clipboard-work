/**
 * Core logic for Online Clipboard (code-first).
 *
 * Privacy model:
 * - Sender gets a 6-digit code. The code is the password: the AES-GCM
 *   256-bit key is derived from it with PBKDF2 (SHA-256, 600k iterations,
 *   random 16-byte salt sent in the peer meta message).
 * - Plaintext never leaves the sender's browser unencrypted. Encrypted
 *   bytes travel peer-to-peer over WebRTC (PeerJS broker = signaling only;
 *   a TURN relay may forward the encrypted bytes when NAT blocks a direct
 *   path — it cannot read them).
 * - Nothing is stored in any backend, database, localStorage or cookies.
 * - Honest limit: a 6-digit code has 1,000,000 possibilities. PBKDF2 makes
 *   guessing slow, the clip lives only 5 minutes, and only the FIRST
 *   receiver is accepted — but anyone who gets the code in time can
 *   receive the clip once. Share it only with your receiver.
 */

export const MAX_CHARS = 2_000_000;
export const EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
export const CHUNK_BYTES = 16 * 1024; // 16 KB per data-channel message
export const PBKDF2_ITERATIONS = 600_000;
export const CODE_LENGTH = 6;
const PEER_ID_PREFIX = "online-clipboard-";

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

// ---------- 6-digit code ----------

/** Cryptographically random 6-digit code, "000000"–"999999" (leading zeros kept). */
export function generateCode(): string {
  // Rejection sampling to avoid modulo bias.
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const buf = new Uint32Array(1);
  let n: number;
  do {
    crypto.getRandomValues(buf);
    n = buf[0];
  } while (n >= limit);
  return String(n % 1_000_000).padStart(CODE_LENGTH, "0");
}

/** Strip spaces/dashes a user may type or paste around the code. */
export function normalizeCode(input: string): string {
  return input.replace(/[\s-]/g, "");
}

export function isValidCode(input: string): boolean {
  return /^\d{6}$/.test(normalizeCode(input));
}

/** Deterministic PeerJS id for a code, so the receiver can find the sender. */
export function peerIdForCode(code: string): string {
  return PEER_ID_PREFIX + normalizeCode(code);
}

/**
 * First-receiver lock: only the first connection is accepted; later ones
 * are refused. If the first connection dies before it ever opens, the lock
 * can be released so a genuine retry is not locked out.
 */
export class ReceiverLock {
  private holder: object | null = null;
  tryAcquire(token: object): boolean {
    if (this.holder !== null) return false;
    this.holder = token;
    return true;
  }
  release(token: object): void {
    if (this.holder === token) this.holder = null;
  }
  get locked(): boolean {
    return this.holder !== null;
  }
}

// ---------- base64url helpers ----------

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

// ---------- code-derived AES-GCM encryption (Web Crypto) ----------

async function deriveKey(code: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(normalizeCode(code)),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export interface EncryptedClip {
  /** base64url PBKDF2 salt — sent to the receiver in the meta message */
  saltB64: string;
  /** IV (12 bytes) + ciphertext, as one byte array */
  payload: Uint8Array;
}

export async function encryptTextWithCode(text: string, code: string): Promise<EncryptedClip> {
  if (!isValidCode(code)) throw new Error("Code must be 6 digits.");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(code, salt);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(text);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext),
  );
  const payload = new Uint8Array(iv.length + cipher.length);
  payload.set(iv, 0);
  payload.set(cipher, iv.length);
  return { saltB64: bytesToBase64Url(salt), payload };
}

export async function decryptPayloadWithCode(
  code: string,
  saltB64: string,
  payload: Uint8Array,
): Promise<string> {
  if (!isValidCode(code)) throw new Error("Code must be 6 digits.");
  const salt = base64UrlToBytes(saltB64);
  const key = await deriveKey(code, salt);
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

// ---------- optional share link (secondary; code entry is primary) ----------

/** Convenience link carrying only the code in the fragment. */
export function buildShareLink(origin: string, code: string): string {
  return `${origin}/#c=${normalizeCode(code)}`;
}

export function parseShareLink(hash: string): { code: string } | { error: string } {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const code = params.get("c") ?? "";
  if (!isValidCode(code)) {
    return { error: "This link has no valid 6-digit code. Enter the code manually instead." };
  }
  return { code: normalizeCode(code) };
}
