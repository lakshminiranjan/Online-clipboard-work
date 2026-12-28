import Peer, { type DataConnection } from "peerjs";
import { chunkBytes, CHUNK_BYTES } from "./clip";

/**
 * Peer-to-peer transfer over WebRTC.
 * PeerJS public cloud broker is used ONLY to introduce the two browsers
 * (signaling). Content travels directly browser-to-browser, already
 * AES-GCM encrypted. The broker never sees content or the key.
 *
 * Wire protocol (JSON control messages + binary chunks):
 *   sender -> {type:"meta", totalBytes, chunks}
 *   sender -> ArrayBuffer chunks (16 KB each), with backpressure
 *   sender -> {type:"done"}
 *   receiver -> {type:"received"} | {type:"error", message}
 */

export interface SenderHandle {
  peerId: string;
  destroy: () => void;
}

const BUFFER_HIGH_WATER = 4 * 1024 * 1024; // pause sending above 4 MB buffered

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

export function startSender(
  payload: Uint8Array,
  callbacks: {
    onReceiverConnected?: () => void;
    onProgress?: (sentBytes: number, totalBytes: number) => void;
    onDelivered?: () => void;
    onError?: (message: string) => void;
  },
): Promise<SenderHandle> {
  return new Promise((resolve, reject) => {
    const peer = new Peer();
    let settled = false;

    peer.on("open", (id) => {
      settled = true;
      resolve({
        peerId: id,
        destroy: () => {
          try {
            peer.destroy();
          } catch {
            /* already gone */
          }
        },
      });
    });

    peer.on("connection", (conn) => {
      callbacks.onReceiverConnected?.();
      conn.on("open", async () => {
        try {
          const chunks = chunkBytes(payload, CHUNK_BYTES);
          conn.send({ type: "meta", totalBytes: payload.length, chunks: chunks.length });
          let sent = 0;
          for (const chunk of chunks) {
            await waitForDrain(conn);
            // copy out of the subarray so the whole buffer isn't retained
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
      conn.on("error", (e) => callbacks.onError?.(e.message));
    });

    peer.on("error", (e) => {
      if (!settled) reject(new Error(e.message));
      else callbacks.onError?.(e.message);
    });
  });
}

export function receivePayload(
  peerId: string,
  callbacks: { onProgress?: (receivedBytes: number, totalBytes: number) => void },
  timeoutMs = 30_000,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const peer = new Peer();
    const chunks: Uint8Array[] = [];
    let totalBytes = -1;
    let received = 0;
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        cleanup();
        reject(
          new Error(
            "Could not reach the sender. The clip may have expired or been deleted, or the sender's tab is closed. Ask for a fresh link.",
          ),
        );
      }
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      try {
        peer.destroy();
      } catch {
        /* ignore */
      }
    };

    peer.on("open", () => {
      const conn = peer.connect(peerId, { reliable: true });
      conn.on("open", () => {
        /* sender starts streaming on open */
      });
      conn.on("data", (data) => {
        if (data instanceof ArrayBuffer) {
          const chunk = new Uint8Array(data);
          chunks.push(chunk);
          received += chunk.length;
          if (totalBytes > 0) callbacks.onProgress?.(received, totalBytes);
          return;
        }
        const msg = data as { type?: string; totalBytes?: number };
        if (msg?.type === "meta" && typeof msg.totalBytes === "number") {
          totalBytes = msg.totalBytes;
          callbacks.onProgress?.(received, totalBytes);
        } else if (msg?.type === "done") {
          finished = true;
          try {
            if (received !== totalBytes) {
              throw new Error(`Incomplete transfer: got ${received} of ${totalBytes} bytes.`);
            }
            const out = new Uint8Array(totalBytes);
            let offset = 0;
            for (const c of chunks) {
              out.set(c, offset);
              offset += c.length;
            }
            conn.send({ type: "received" });
            // give the ack a moment to flush before tearing down
            setTimeout(cleanup, 300);
            resolve(out);
          } catch (e) {
            cleanup();
            reject(e instanceof Error ? e : new Error("Transfer failed."));
          }
        }
      });
      conn.on("error", (e) => {
        if (!finished) {
          cleanup();
          reject(new Error(e.message));
        }
      });
      conn.on("close", () => {
        if (!finished && received === 0) {
          cleanup();
          reject(
            new Error(
              "Connection closed before any data arrived. The clip may have expired or been deleted.",
            ),
          );
        }
      });
    });

    peer.on("error", (e) => {
      if (!finished) {
        cleanup();
        const msg =
          e.type === "peer-unavailable"
            ? "Sender not found. The clip has expired, was deleted, or the sender closed their tab. Ask for a fresh link."
            : e.message;
        reject(new Error(msg));
      }
    });
  });
}
