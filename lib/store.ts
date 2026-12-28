/**
 * Ephemeral clip store for the encrypted relay.
 *
 * Holds CIPHERTEXT ONLY. Production uses Redis (Upstash via REDIS_URL):
 * every key carries a TTL aligned to the clip's 5-minute expiry, so the
 * clip auto-deletes and can also be wiped instantly with DELETE. Redis is
 * shared across serverless instances, unlike per-instance RAM — which is
 * why the relay moved here after two-tab tests failed on Vercel.
 *
 * When REDIS_URL is absent (local dev / tests) an in-memory store with the
 * same contract is used instead.
 *
 * The server/Redis see the code (lookup id), salt and ciphertext size —
 * never plaintext or the code-derived key.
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

export interface CreateInput {
  code: string;
  saltB64: string;
  totalBytes: number;
  totalChunks: number;
  chunkBytes?: number;
}

/** Async contract shared by the Redis and in-memory implementations. */
export interface ClipStoreLike {
  create(input: CreateInput): Promise<ClipMeta>;
  meta(code: string): Promise<ClipMeta>;
  putChunk(code: string, index: number, data: Uint8Array): Promise<ClipMeta>;
  claim(code: string, token?: string | null): Promise<{ claimToken: string; meta: ClipMeta }>;
  getChunk(code: string, index: number, token?: string | null): Promise<Uint8Array>;
  delete(code: string): Promise<boolean>;
}

const SALT_B64_RE = /^[A-Za-z0-9_-]{16,64}$/;

function randomToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface ValidatedCreate {
  code: string;
  saltB64: string;
  totalBytes: number;
  totalChunks: number;
  chunkBytes: number;
}

function validateCreate(input: CreateInput): ValidatedCreate {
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
  return { code, saltB64: input.saltB64, totalBytes: input.totalBytes, totalChunks: input.totalChunks, chunkBytes };
}

function validCodeOrThrow(rawCode: string): string {
  const code = normalizeCode(rawCode);
  if (!isValidCode(code)) throw new StoreError(400, "Code must be 6 digits.");
  return code;
}

function expectedChunkSize(totalBytes: number, chunkBytes: number, totalChunks: number, index: number): number {
  return index < totalChunks - 1 ? chunkBytes : totalBytes - chunkBytes * (totalChunks - 1);
}

function checkChunkIndex(totalChunks: number, index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= totalChunks)
    throw new StoreError(400, "Chunk index out of range.");
}

// ---------------------------------------------------------------------------
// In-memory implementation (local dev / tests, no REDIS_URL)
// ---------------------------------------------------------------------------

interface ClipRecord extends ValidatedCreate {
  createdAt: number;
  expiresAt: number;
  chunks: (Uint8Array | null)[];
  fetched: Set<number>;
  claimToken: string | null;
}

export class MemoryClipStore implements ClipStoreLike {
  private clips = new Map<string, ClipRecord>();

  constructor(private now: () => number = Date.now) {}

  private sweep(): void {
    const t = this.now();
    for (const [code, rec] of this.clips) if (t >= rec.expiresAt) this.destroy(code);
  }

  private destroy(code: string): void {
    const rec = this.clips.get(code);
    if (rec) for (const c of rec.chunks) c?.fill(0);
    this.clips.delete(code);
  }

  private live(rawCode: string): ClipRecord {
    const code = validCodeOrThrow(rawCode);
    const rec = this.clips.get(code);
    if (!rec) throw new StoreError(404, "Clip not found. It may have expired or been deleted.");
    if (this.now() >= rec.expiresAt) {
      this.destroy(code);
      throw new StoreError(404, "Clip expired and was deleted.");
    }
    return rec;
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

  async create(input: CreateInput): Promise<ClipMeta> {
    this.sweep();
    const v = validateCreate(input);
    if (this.clips.has(v.code)) throw new StoreError(409, "Code already in use. Generate a new code.");
    const createdAt = this.now();
    const rec: ClipRecord = {
      ...v,
      createdAt,
      expiresAt: createdAt + EXPIRY_MS,
      chunks: new Array<Uint8Array | null>(v.totalChunks).fill(null),
      fetched: new Set(),
      claimToken: null,
    };
    this.clips.set(v.code, rec);
    return this.metaOf(rec);
  }

  async meta(code: string): Promise<ClipMeta> {
    return this.metaOf(this.live(code));
  }

  async putChunk(code: string, index: number, data: Uint8Array): Promise<ClipMeta> {
    const rec = this.live(code);
    if (rec.claimToken !== null)
      throw new StoreError(409, "Clip already claimed by a receiver; uploads are closed.");
    checkChunkIndex(rec.totalChunks, index);
    const expected = expectedChunkSize(rec.totalBytes, rec.chunkBytes, rec.totalChunks, index);
    if (data.length !== expected)
      throw new StoreError(400, `Chunk ${index} must be exactly ${expected} bytes.`);
    rec.chunks[index]?.fill(0);
    rec.chunks[index] = new Uint8Array(data);
    return this.metaOf(rec);
  }

  async claim(code: string, token?: string | null): Promise<{ claimToken: string; meta: ClipMeta }> {
    const rec = this.live(code);
    if (!this.metaOf(rec).complete)
      throw new StoreError(409, "Clip is still uploading. Try again in a moment.");
    if (rec.claimToken === null) rec.claimToken = randomToken();
    else if (!token || token !== rec.claimToken)
      throw new StoreError(410, "This clip was already received. Ask the sender for a new code.");
    return { claimToken: rec.claimToken, meta: this.metaOf(rec) };
  }

  async getChunk(code: string, index: number, token?: string | null): Promise<Uint8Array> {
    const rec = this.live(code);
    if (rec.claimToken === null || !token || token !== rec.claimToken)
      throw new StoreError(403, "Claim this clip with its code before downloading.");
    checkChunkIndex(rec.totalChunks, index);
    const chunk = rec.chunks[index];
    if (!chunk) throw new StoreError(409, "Chunk not uploaded yet.");
    rec.fetched.add(index);
    return new Uint8Array(chunk);
  }

  async delete(code: string): Promise<boolean> {
    const c = validCodeOrThrow(code);
    const existed = this.clips.has(c);
    this.destroy(c);
    return existed;
  }

  get size(): number {
    this.sweep();
    return this.clips.size;
  }
}

/** Back-compat alias. */
export { MemoryClipStore as ClipStore };

// ---------------------------------------------------------------------------
// Redis implementation (production)
// ---------------------------------------------------------------------------

/**
 * Minimal Redis surface the store needs. The real adapter wraps the `redis`
 * npm client; tests inject a fake with the same semantics (NX, PX expiry).
 * `redis` (TCP, REDIS_URL) is used rather than deriving an Upstash REST
 * endpoint because Vercel's Upstash integration provides REDIS_URL
 * directly, and node-redis handles TLS + reconnects in serverless.
 */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  /** Returns "OK" if set, null if NX and key existed. */
  set(key: string, value: string, opts: { nx?: boolean; px: number }): Promise<string | null>;
  del(keys: string[]): Promise<number>;
  sAdd(key: string, member: string): Promise<number>;
  sCard(key: string): Promise<number>;
  pExpire(key: string, px: number): Promise<boolean>;
  exists(key: string): Promise<boolean>;
}

interface StoredMeta extends ValidatedCreate {
  createdAt: number;
  expiresAt: number;
}

const metaKey = (code: string) => `clip:${code}:meta`;
const chunkKey = (code: string, i: number) => `clip:${code}:chunk:${i}`;
const claimKey = (code: string) => `clip:${code}:claim`;
const uploadedKey = (code: string) => `clip:${code}:uploaded`;
const fetchedKey = (code: string) => `clip:${code}:fetched`;

export class RedisClipStore implements ClipStoreLike {
  constructor(
    private redis: () => Promise<RedisLike>,
    private now: () => number = Date.now,
  ) {}

  private remainingPx(meta: StoredMeta): number {
    return meta.expiresAt - this.now();
  }

  private async liveMeta(r: RedisLike, rawCode: string): Promise<{ code: string; meta: StoredMeta }> {
    const code = validCodeOrThrow(rawCode);
    const raw = await r.get(metaKey(code));
    if (!raw) throw new StoreError(404, "Clip not found. It may have expired or been deleted.");
    const meta = JSON.parse(raw) as StoredMeta;
    if (this.remainingPx(meta) <= 0) {
      await this.deleteAll(r, code, meta.totalChunks);
      throw new StoreError(404, "Clip expired and was deleted.");
    }
    return { code, meta };
  }

  private async metaOf(r: RedisLike, meta: StoredMeta): Promise<ClipMeta> {
    const [uploadedChunks, claimed, fetched] = await Promise.all([
      r.sCard(uploadedKey(meta.code)),
      r.exists(claimKey(meta.code)),
      r.sCard(fetchedKey(meta.code)),
    ]);
    return {
      code: meta.code,
      saltB64: meta.saltB64,
      totalBytes: meta.totalBytes,
      totalChunks: meta.totalChunks,
      chunkBytes: meta.chunkBytes,
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      uploadedChunks,
      complete: uploadedChunks === meta.totalChunks,
      claimed,
      downloaded: fetched === meta.totalChunks,
    };
  }

  private async deleteAll(r: RedisLike, code: string, totalChunks: number): Promise<number> {
    const keys = [metaKey(code), claimKey(code), uploadedKey(code), fetchedKey(code)];
    for (let i = 0; i < totalChunks; i++) keys.push(chunkKey(code, i));
    return r.del(keys);
  }

  async create(input: CreateInput): Promise<ClipMeta> {
    const v = validateCreate(input);
    const createdAt = this.now();
    const meta: StoredMeta = { ...v, createdAt, expiresAt: createdAt + EXPIRY_MS };
    const r = await this.redis();
    // Atomic collision check: only one live clip per code.
    const ok = await r.set(metaKey(v.code), JSON.stringify(meta), { nx: true, px: EXPIRY_MS });
    if (!ok) throw new StoreError(409, "Code already in use. Generate a new code.");
    return this.metaOf(r, meta);
  }

  async meta(code: string): Promise<ClipMeta> {
    const r = await this.redis();
    const { meta } = await this.liveMeta(r, code);
    return this.metaOf(r, meta);
  }

  async putChunk(code: string, index: number, data: Uint8Array): Promise<ClipMeta> {
    const r = await this.redis();
    const { code: c, meta } = await this.liveMeta(r, code);
    if (await r.exists(claimKey(c)))
      throw new StoreError(409, "Clip already claimed by a receiver; uploads are closed.");
    checkChunkIndex(meta.totalChunks, index);
    const expected = expectedChunkSize(meta.totalBytes, meta.chunkBytes, meta.totalChunks, index);
    if (data.length !== expected)
      throw new StoreError(400, `Chunk ${index} must be exactly ${expected} bytes.`);
    const px = Math.max(1, this.remainingPx(meta));
    // Ciphertext chunk as base64 (binary-safe); TTL aligned to clip expiry.
    await r.set(chunkKey(c, index), Buffer.from(data).toString("base64"), { px });
    await r.sAdd(uploadedKey(c), String(index));
    await r.pExpire(uploadedKey(c), px);
    return this.metaOf(r, meta);
  }

  async claim(code: string, token?: string | null): Promise<{ claimToken: string; meta: ClipMeta }> {
    const r = await this.redis();
    const { code: c, meta } = await this.liveMeta(r, code);
    if ((await r.sCard(uploadedKey(c))) !== meta.totalChunks)
      throw new StoreError(409, "Clip is still uploading. Try again in a moment.");
    const px = Math.max(1, this.remainingPx(meta));
    const mine = randomToken();
    // Atomic first-receiver lock.
    const won = await r.set(claimKey(c), mine, { nx: true, px });
    if (won) return { claimToken: mine, meta: await this.metaOf(r, meta) };
    const existing = await r.get(claimKey(c));
    if (existing && token && token === existing)
      return { claimToken: existing, meta: await this.metaOf(r, meta) }; // same-session retry
    throw new StoreError(410, "This clip was already received. Ask the sender for a new code.");
  }

  async getChunk(code: string, index: number, token?: string | null): Promise<Uint8Array> {
    const r = await this.redis();
    const { code: c, meta } = await this.liveMeta(r, code);
    const claim = await r.get(claimKey(c));
    if (!claim || !token || token !== claim)
      throw new StoreError(403, "Claim this clip with its code before downloading.");
    checkChunkIndex(meta.totalChunks, index);
    const raw = await r.get(chunkKey(c, index));
    if (raw === null) throw new StoreError(409, "Chunk not uploaded yet.");
    await r.sAdd(fetchedKey(c), String(index));
    await r.pExpire(fetchedKey(c), Math.max(1, this.remainingPx(meta)));
    return new Uint8Array(Buffer.from(raw, "base64"));
  }

  async delete(code: string): Promise<boolean> {
    const c = validCodeOrThrow(code);
    const r = await this.redis();
    const raw = await r.get(metaKey(c));
    const totalChunks = raw ? (JSON.parse(raw) as StoredMeta).totalChunks : 0;
    const removed = await this.deleteAll(r, c, totalChunks);
    return removed > 0;
  }
}

// ---------------------------------------------------------------------------
// Real Redis client (lazy singleton, serverless-friendly)
// ---------------------------------------------------------------------------

const globalState = globalThis as typeof globalThis & {
  __clipStore?: ClipStoreLike;
  __redisLike?: Promise<RedisLike>;
};

function redisLike(url: string): Promise<RedisLike> {
  globalState.__redisLike ??= (async () => {
    const { createClient } = await import("redis");
    const client = createClient({
      url,
      socket: {
        connectTimeout: 10_000,
        reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 2_000),
      },
    });
    // Never log the URL/credentials — message only.
    client.on("error", (e) => console.error("redis error:", e instanceof Error ? e.message : "unknown"));
    await client.connect();
    const like: RedisLike = {
      get: (key) => client.get(key),
      set: (key, value, opts) =>
        client.set(key, value, { ...(opts.nx ? { NX: true as const } : {}), PX: opts.px }),
      del: (keys) => (keys.length ? client.del(keys) : Promise.resolve(0)),
      sAdd: (key, member) => client.sAdd(key, member),
      sCard: (key) => client.sCard(key),
      pExpire: async (key, px) => (await client.pExpire(key, px)) === 1,
      exists: async (key) => (await client.exists(key)) === 1,
    };
    return like;
  })().catch((e) => {
    globalState.__redisLike = undefined; // allow retry on next request
    throw e;
  });
  return globalState.__redisLike;
}

/**
 * Redis when REDIS_URL is set (production/preview on Vercel), in-memory
 * otherwise (local dev/tests).
 */
export function getStore(): ClipStoreLike {
  if (!globalState.__clipStore) {
    const url = process.env.REDIS_URL;
    globalState.__clipStore = url
      ? new RedisClipStore(() => redisLike(url))
      : new MemoryClipStore();
  }
  return globalState.__clipStore;
}
