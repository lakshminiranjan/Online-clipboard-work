import Peer, { type DataConnection } from "peerjs";
import {
  chunkBytes,
  generateCode,
  peerIdForCode,
  ReceiverLock,
  CHUNK_BYTES,
  type EncryptedClip,
} from "./clip";

/**
 * Peer-to-peer transfer over WebRTC.
 *
 * - PeerJS public cloud broker: signaling/introduction only. It sees the
 *   peer ids (which contain the 6-digit code) and connection metadata,
 *   never content. The decryption key is derived from the code in each
 *   browser and never transmitted.
 * - ICE: Google STUN for direct paths PLUS a free public TURN relay
 *   (OpenRelay) so connections still work when NAT/firewalls block direct
 *   peer-to-peer — the original "Could not reach the sender" failure.
 *   A TURN relay only forwards the already AES-GCM-encrypted bytes; it
 *   cannot read them.
 *
 * Wire protocol:
 *   sender -> {type:"meta", totalBytes, chunks, salt}
 *   sender -> ArrayBuffer chunks (16 KB each), with backpressure
 *   sender -> {type:"done"}
 *   receiver -> {type:"received"} | {type:"error", message}
 */

export const ICE_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  {
    urls: [
      "turn:openrelay.metered.ca:80",
      "turn:openrelay.metered.ca:443",
      "turn:openrelay.metered.ca:443?transport=tcp",
    ],
    username: "openrelayproject",
    credential: "openrelayproject",
  },
];

const PEER_OPTIONS = { config: { iceServers: ICE_SERVERS } };

export interface SenderHandle {
  code: string;
  peerId: string;
  destroy: () => void;
}

const BUFFER_HIGH_WATER = 4 * 1024 * 1024; // pause sending above 4 MB buffered
const MAX_CODE_ATTEMPTS = 8;

function waitForDrain(conn: DataConnection): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      const dc = (conn as unknown as { dataChannel?: RTCDataChannel }).dataChannel;
      if (!dc || dc.bufferedAmount < BUFFER_HIGH_WATER) return resolve();
      setTimeout(check, 30);
    };
    check();
  });
}

/**
 * Start hosting a clip under a fresh 6-digit code.
 *
 * `createPayload(code)` must encrypt for that code (the key is derived from
 * it). If the code's peer id is already taken on the broker
 * ("unavailable-id"), a new code is generated, the payload re-encrypted,
 * and hosting retried — the returned handle carries the final code.
 * Only the FIRST receiver connection is accepted; others are refused.
 */
export async function startSender(
  createPayload: (code: string) => Promise<EncryptedClip>,
  callbacks: {
    onReceiverConnected?: () => void;
    onProgress?: (sentBytes: number, totalBytes: number) => void;
    onDelivered?: () => void;
    onExtraReceiverRefused?: () => void;
    onError?: (message: string) => void;
  },
  opts: { generateCodeFn?: () => string; maxAttempts?: number } = {},
): Promise<SenderHandle> {
  const gen = opts.generateCodeFn ?? generateCode;
  const maxAttempts = opts.maxAttempts ?? MAX_CODE_ATTEMPTS;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const code = gen();
    const { payload, saltB64 } = await createPayload(code);
    try {
      return await hostOnce(code, payload, saltB64, callbacks);
    } catch (e) {
      payload.fill(0);
      lastError = e instanceof Error ? e : new Error("Could not start hosting.");
      if ((e as { type?: string })?.type !== "unavailable-id") throw lastError;
      // Code collision on the broker — loop and regenerate a fresh code.
    }
  }
  throw lastError ?? new Error("Could not get a free code. Try again.");
}

function hostOnce(
  code: string,
  payload: Uint8Array,
  saltB64: string,
  callbacks: Parameters<typeof startSender>[1],
): Promise<SenderHandle> {
  return new Promise((resolve, reject) => {
    const peerId = peerIdForCode(code);
    const peer = new Peer(peerId, PEER_OPTIONS);
    const lock = new ReceiverLock();
    let opened = false;

    const destroy = () => {
      payload.fill(0);
      try {
        peer.destroy();
      } catch {
        /* already gone */
      }
    };

    peer.on("open", () => {
      opened = true;
      resolve({ code, peerId, destroy });
    });

    peer.on("connection", (conn) => {
      const token = {};
      if (!lock.tryAcquire(token)) {
        callbacks.onExtraReceiverRefused?.();
        try {
          conn.close();
        } catch {
          /* ignore */
        }
        return;
      }
      let connOpened = false;
      conn.on("open", async () => {
        connOpened = true;
        callbacks.onReceiverConnected?.();
        try {
          const chunks = chunkBytes(payload, CHUNK_BYTES);
          conn.send({ type: "meta", totalBytes: payload.length, chunks: chunks.length, salt: saltB64 });
          let sent = 0;
          for (const chunk of chunks) {
            await waitForDrain(conn);
            conn.send(chunk.slice().buffer);
            sent += chunk.length;
            callbacks.onProgress?.(sent, payload.length);
          }
          conn.send({ type: "done" });
        } catch (e) {
          callbacks.onError?.(e instanceof Error ? e.message : "Send failed.");
        }
      });
      conn.on("data", (data) => {
        const msg = data as { type?: string };
        if (msg?.type === "received") callbacks.onDelivered?.();
      });
      conn.on("close", () => {
        // Never established -> free the lock so a real retry can connect.
        if (!connOpened) lock.release(token);
      });
      conn.on("error", (e) => {
        if (!connOpened) lock.release(token);
        callbacks.onError?.(e.message);
      });
    });

    peer.on("error", (e) => {
      if (!opened) {
        try {
          peer.destroy();
        } catch {
          /* ignore */
        }
        const err = new Error(e.message) as Error & { type?: string };
        err.type = e.type;
        reject(err);
      } else if (e.type !== "peer-unavailable") {
        callbacks.onError?.(e.message);
      }
    });
  });
}

export type ReceiveErrorKind = "not-found" | "timeout" | "connection" | "incomplete";

export class ReceiveError extends Error {
  kind: ReceiveErrorKind;
  constructor(kind: ReceiveErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface ReceivedClip {
  payload: Uint8Array;
  saltB64: string;
}

/**
 * Receive the clip for a 6-digit code. `timeoutMs` is an inactivity
 * timeout: it resets whenever data arrives, so a large clip on a slow
 * relay is not cut off mid-transfer.
 */
export function receivePayload(
  code: string,
  callbacks: {
    onProgress?: (receivedBytes: number, totalBytes: number) => void;
    onStatus?: (status: string) => void;
  },
  timeoutMs = 60_000,
): Promise<ReceivedClip> {
  return new Promise((resolve, reject) => {
    // PeerJS constructor is Peer(id?, options?) — passing options as the
    // first argument makes it an (invalid) id and the peer never opens.
    const peer = new Peer(undefined as unknown as string, PEER_OPTIONS);
    const chunks: Uint8Array[] = [];
    let totalBytes = -1;
    let saltB64 = "";
    let received = 0;
    let finished = false;
    let timer: ReturnType<typeof setTimeout>;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        peer.destroy();
      } catch {
        /* ignore */
      }
    };
    const fail = (kind: ReceiveErrorKind, message: string) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new ReceiveError(kind, message));
    };
    const armTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fail(
          "timeout",
          received > 0
            ? "The transfer stalled and timed out. Check both connections and try again with the same code (sender tab must stay open)."
            : "Timed out reaching the sender. The code may be wrong, the clip may have expired or been deleted, or the sender's tab is closed. Check the code and retry.",
        );
      }, timeoutMs);
    };

    callbacks.onStatus?.("Finding sender…");
    armTimer();

    peer.on("open", () => {
      callbacks.onStatus?.("Connecting to sender (direct or relay)…");
      const conn = peer.connect(peerIdForCode(code), { reliable: true });

      const pc = (conn as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;
      pc?.addEventListener?.("iceconnectionstatechange", () => {
        if (pc.iceConnectionState === "failed") {
          fail(
            "connection",
            "Connection to the sender failed (network/NAT). Try again — a relay path is used automatically when a direct one is blocked.",
          );
        }
      });

      conn.on("open", () => {
        callbacks.onStatus?.("Connected — receiving encrypted clip…");
        armTimer();
      });
      conn.on("data", (data) => {
        armTimer();
        if (data instanceof ArrayBuffer) {
          const chunk = new Uint8Array(data);
          chunks.push(chunk);
          received += chunk.length;
          if (totalBytes > 0) callbacks.onProgress?.(received, totalBytes);
          return;
        }
        const msg = data as { type?: string; totalBytes?: number; salt?: string };
        if (msg?.type === "meta" && typeof msg.totalBytes === "number") {
          totalBytes = msg.totalBytes;
          saltB64 = typeof msg.salt === "string" ? msg.salt : "";
          callbacks.onProgress?.(received, totalBytes);
        } else if (msg?.type === "done") {
          if (received !== totalBytes || !saltB64) {
            fail(
              "incomplete",
              `Incomplete transfer: got ${received} of ${totalBytes} bytes. Try receiving again.`,
            );
            return;
          }
          finished = true;
          const out = new Uint8Array(totalBytes);
          let offset = 0;
          for (const c of chunks) {
            out.set(c, offset);
            offset += c.length;
          }
          try {
            conn.send({ type: "received" });
          } catch {
            /* ack is best-effort */
          }
          setTimeout(cleanup, 300);
          resolve({ payload: out, saltB64 });
        }
      });
      conn.on("error", (e) => {
        fail("connection", `Connection error: ${e.message}. Try again.`);
      });
      conn.on("close", () => {
        if (!finished && received === 0) {
          fail(
            "connection",
            "Connection closed before any data arrived. The clip may already have been received by someone else, expired, or been deleted.",
          );
        }
      });
    });

    peer.on("error", (e) => {
      if (e.type === "peer-unavailable") {
        fail(
          "not-found",
          "No sender found for this code. It may be wrong, expired (5 minutes), deleted, or already received. Check the code and retry, or ask the sender for a fresh code.",
        );
      } else {
        fail("connection", `Could not connect: ${e.message}. Try again.`);
      }
    });
  });
}
