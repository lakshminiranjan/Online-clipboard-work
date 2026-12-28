/**
 * Browser client for the encrypted relay API.
 * Only ciphertext crosses the network; plaintext and the code-derived
 * key never leave the browser.
 */
import { CHUNK_BYTES, chunkBytes, joinChunks } from "./clip";
import type { ClipMeta } from "./store";

export class RelayError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function expectOk(res: Response): Promise<Response> {
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  throw new RelayError(res.status, body?.error ?? `Request failed (${res.status}).`);
}

export async function createClip(
  code: string,
  saltB64: string,
  totalBytes: number,
): Promise<ClipMeta> {
  const res = await fetch("/api/clips", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      saltB64,
      totalBytes,
      totalChunks: Math.ceil(totalBytes / CHUNK_BYTES),
      chunkBytes: CHUNK_BYTES,
    }),
  });
  return (await expectOk(res)).json();
}

export async function uploadPayload(
  code: string,
  payload: Uint8Array,
  onProgress?: (sent: number, total: number) => void,
): Promise<void> {
  const chunks = chunkBytes(payload, CHUNK_BYTES);
  let sent = 0;
  for (let i = 0; i < chunks.length; i++) {
    const res = await fetch(`/api/clips/${code}/chunks/${i}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: chunks[i].slice() as BodyInit,
    });
    await expectOk(res);
    sent += chunks[i].length;
    onProgress?.(sent, payload.length);
  }
}

export async function fetchMeta(code: string): Promise<ClipMeta> {
  return (await expectOk(await fetch(`/api/clips/${code}`))).json();
}

export async function deleteClip(code: string): Promise<void> {
  await expectOk(await fetch(`/api/clips/${code}`, { method: "DELETE" }));
}

const tokenKey = (code: string) => `clip-claim-${code}`;

/** Claim (first receiver wins) and download + reassemble the ciphertext. */
export async function downloadPayload(
  code: string,
  onProgress?: (got: number, total: number) => void,
): Promise<{ payload: Uint8Array; saltB64: string }> {
  const savedToken = sessionStorage.getItem(tokenKey(code));
  const claimRes = await fetch(`/api/clips/${code}/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ claimToken: savedToken }),
  });
  const { claimToken, meta } = (await (await expectOk(claimRes)).json()) as {
    claimToken: string;
    meta: ClipMeta;
  };
  sessionStorage.setItem(tokenKey(code), claimToken);

  const chunks: Uint8Array[] = [];
  let got = 0;
  for (let i = 0; i < meta.totalChunks; i++) {
    const res = await fetch(`/api/clips/${code}/chunks/${i}`, {
      headers: { "x-claim-token": claimToken },
    });
    const buf = new Uint8Array(await (await expectOk(res)).arrayBuffer());
    chunks.push(buf);
    got += buf.length;
    onProgress?.(got, meta.totalBytes);
  }
  return { payload: joinChunks(chunks, meta.totalBytes), saltB64: meta.saltB64 };
}

export function forgetClaim(code: string): void {
  sessionStorage.removeItem(tokenKey(code));
}
