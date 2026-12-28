/**
 * Ephemeral in-RAM clip store for the encrypted relay.
 *
 * Holds CIPHERTEXT ONLY, in server memory (globalThis Map). No database,
 * no disk, no Blob/KV. Every clip expires exactly EXPIRY_MS after creation
 * (lazy check on every access + sweep) and can be deleted instantly.
 * If the serverless instance recycles, clips vanish early — fail-safe for
 * privacy; receivers then get a plain not-found.
 */
import { CHUNK_BYTES, EXPIRY_MS, MAX_PAYLOAD_BYTES, isValidCode, normalizeCode } from "./clip";

export class StoreError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ClipMeta {
  code: string;
  saltB64: string;
  totalBytes: number;
  totalChunks: number;
  chunkBytes: number;
  createdAt: number;
  expiresAt: number;
  uploadedChunks: number;
  complete: boolean;
  claimed: boolean;
  downloaded: boolean;
}

interface ClipRecord extends Omit<ClipMeta, "uploadedChunks" | "complete" | "claimed" | "downloaded"> {
  chunks: (Uint8Array | null)[];
  fetched: Set<number>;
  claimToken: string | null;
}

const SALT_B64_RE = /^[A-Za-z0-9_-]{16,64}$/;

function randomToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class ClipStore {
  private clips = new Map<string, ClipRecord>();

  constructor(private now: () => number = Date.now) {}

  private sweep(): void {
    const t = this.now();
    for (const [code, rec] of this.clips) {
      if (t >= rec.expiresAt) this.destroy(code);
    }
  }

  private destroy(code: string): void {
    const rec = this.clips.get(code);
    if (rec) for (const c of rec.chunks) c?.fill(0);
    this.clips.delete(code);
  }

  /** Live record or throw 404 (expired records are deleted on access). */
  private live(rawCode: string): ClipRecord {
    const code = normalizeCode(rawCode);
    if (!isValidCode(code)) throw new StoreError(400, "Code must be 6 digits.");
    const rec = this.clips.get(code);
    if (!rec) throw new StoreError(404, "Clip not found. It may have expired or been deleted.");
    if (this.now() >= rec.expiresAt) {
      this.destroy(code);
      throw new StoreError(404, "Clip expired and was deleted.");
    }
    return rec;
  }

  create(input: {
    code: string;
    saltB64: string;
    totalBytes: number;
    totalChunks: number;
    chunkBytes?: number;
  }): ClipMeta {
    this.sweep();
    const code = normalizeCode(input.code ?? "");
    if (!isValidCode(code)) throw new StoreError(400, "Code must be 6 digits.");
    if (typeof input.saltB64 !== "string" || !SALT_B64_RE.test(input.saltB64))
      throw new StoreError(400, "Invalid salt.");
    const chunkBytes = input.chunkBytes ?? CHUNK_BYTES;
    if (!Number.isInteger(chunkBytes) || chunkBytes < 1024 || chunkBytes > 512 * 1024)
      throw new StoreError(400, "Invalid chunk size.");
    if (
      !Number.isInteger(input.totalBytes) ||
      input.totalBytes < 29 || // IV + GCM tag + at least 1 byte
      input.totalBytes > MAX_PAYLOAD_BYTES
    )
      throw new StoreError(413, `Clip too large. Limit is ${MAX_PAYLOAD_BYTES} encrypted bytes.`);
    const expectedChunks = Math.ceil(input.totalBytes / chunkBytes);
    if (input.totalChunks !== expectedChunks)
      throw new StoreError(400, `totalChunks must be ${expectedChunks} for this size.`);
    if (this.clips.has(code))
      throw new StoreError(409, "Code already in use. Generate a new code.");

    const createdAt = this.now();
    const rec: ClipRecord = {
      code,
      saltB64: input.saltB64,
      totalBytes: input.totalBytes,
      totalChunks: input.totalChunks,
      chunkBytes,
      createdAt,
      expiresAt: createdAt + EXPIRY_MS,
      chunks: new Array<Uint8Array | null>(input.totalChunks).fill(null),
      fetched: new Set(),
      claimToken: null,
    };
    this.clips.set(code, rec);
    return this.metaOf(rec);
  }

  private metaOf(rec: ClipRecord): ClipMeta {
    const uploadedChunks = rec.chunks.filter(Boolean).length;
    return {
      code: rec.code,
      saltB64: rec.saltB64,
      totalBytes: rec.totalBytes,
      totalChunks: rec.totalChunks,
      chunkBytes: rec.chunkBytes,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      uploadedChunks,
      complete: uploadedChunks === rec.totalChunks,
      claimed: rec.claimToken !== null,
      downloaded: rec.fetched.size === rec.totalChunks,
    };
  }

  meta(code: string): ClipMeta {
    return this.metaOf(this.live(code));
  }

  private expectedChunkSize(rec: ClipRecord, index: number): number {
    return index < rec.totalChunks - 1
      ? rec.chunkBytes
      : rec.totalBytes - rec.chunkBytes * (rec.totalChunks - 1);
  }

  putChunk(code: string, index: number, data: Uint8Array): ClipMeta {
    const rec = this.live(code);
    if (rec.claimToken !== null)
      throw new StoreError(409, "Clip already claimed by a receiver; uploads are closed.");
    if (!Number.isInteger(index) || index < 0 || index >= rec.totalChunks)
      throw new StoreError(400, "Chunk index out of range.");
    const expected = this.expectedChunkSize(rec, index);
    if (data.length !== expected)
      throw new StoreError(400, `Chunk ${index} must be exactly ${expected} bytes.`);
    rec.chunks[index]?.fill(0);
    rec.chunks[index] = new Uint8Array(data); // copy; caller buffer may be reused
    return this.metaOf(rec);
  }

  /**
   * First-receiver claim. First caller gets a claim token; the same token
   * may re-claim (same-session retry). Anyone else gets 410.
   */
  claim(code: string, token?: string | null): { claimToken: string; meta: ClipMeta } {
    const rec = this.live(code);
    const meta = this.metaOf(rec);
    if (!meta.complete)
      throw new StoreError(409, "Clip is still uploading. Try again in a moment.");
    if (rec.claimToken === null) {
      rec.claimToken = randomToken();
    } else if (!token || token !== rec.claimToken) {
      throw new StoreError(410, "This clip was already received. Ask the sender for a new code.");
    }
    return { claimToken: rec.claimToken, meta: this.metaOf(rec) };
  }

  getChunk(code: string, index: number, token?: string | null): Uint8Array {
    const rec = this.live(code);
    if (rec.claimToken === null || !token || token !== rec.claimToken)
      throw new StoreError(403, "Claim this clip with its code before downloading.");
    if (!Number.isInteger(index) || index < 0 || index >= rec.totalChunks)
      throw new StoreError(400, "Chunk index out of range.");
    const chunk = rec.chunks[index];
    if (!chunk) throw new StoreError(409, "Chunk not uploaded yet.");
    rec.fetched.add(index);
    return new Uint8Array(chunk);
  }

  /** Delete immediately. Returns false if there was nothing (already gone). */
  delete(code: string): boolean {
    const c = normalizeCode(code);
    if (!isValidCode(c)) throw new StoreError(400, "Code must be 6 digits.");
    const existed = this.clips.has(c);
    this.destroy(c);
    return existed;
  }

  get size(): number {
    this.sweep();
    return this.clips.size;
  }
}

// Singleton surviving Next.js module reloads / route bundling in one instance.
const globalStore = globalThis as typeof globalThis & { __clipStore?: ClipStore };
export function getStore(): ClipStore {
  globalStore.__clipStore ??= new ClipStore();
  return globalStore.__clipStore;
}
