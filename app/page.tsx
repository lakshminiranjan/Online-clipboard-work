"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  MAX_CHARS,
  EXPIRY_MS,
  validateText,
  encryptText,
  decryptPayload,
  buildShareLink,
  parseShareLink,
  shortCode,
  formatCountdown,
  msRemaining,
  isExpired,
} from "@/lib/clip";
import { startSender, receivePayload, type SenderHandle } from "@/lib/peer";

type Mode = "send" | "receive";
type SendState =
  | "idle"
  | "encrypting"
  | "waiting"
  | "sending"
  | "delivered"
  | "expired"
  | "deleted"
  | "error";
type RecvState = "idle" | "connecting" | "receiving" | "decrypting" | "done" | "error";

export default function Home() {
  const [mode, setMode] = useState<Mode>("send");

  // ---- sender ----
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [charCount, setCharCount] = useState(0);
  const [sendState, setSendState] = useState<SendState>("idle");
  const [shareLink, setShareLink] = useState("");
  const [code, setCode] = useState("");
  const [createdAt, setCreatedAt] = useState(0);
  const [remaining, setRemaining] = useState(EXPIRY_MS);
  const [sendProgress, setSendProgress] = useState(0);
  const [sendError, setSendError] = useState("");
  const [linkCopied, setLinkCopied] = useState(false);
  const senderRef = useRef<SenderHandle | null>(null);
  const payloadRef = useRef<Uint8Array | null>(null);

  // ---- receiver ----
  const [recvState, setRecvState] = useState<RecvState>("idle");
  const [recvProgress, setRecvProgress] = useState(0);
  const [recvError, setRecvError] = useState("");
  const [receivedText, setReceivedText] = useState("");
  const [textCopied, setTextCopied] = useState(false);
  const recvStartedRef = useRef(false);

  const wipeSender = useCallback((next: SendState) => {
    senderRef.current?.destroy();
    senderRef.current = null;
    if (payloadRef.current) {
      payloadRef.current.fill(0);
      payloadRef.current = null;
    }
    if (textareaRef.current) textareaRef.current.value = "";
    setCharCount(0);
    setShareLink("");
    setCode("");
    setSendState(next);
  }, []);

  // Detect receive mode from the URL fragment on load.
  useEffect(() => {
    if (!window.location.hash || recvStartedRef.current) return;
    const parsed = parseShareLink(window.location.hash);
    setMode("receive");
    if ("error" in parsed) {
      setRecvState("error");
      setRecvError(parsed.error);
      return;
    }
    if (isExpired(parsed.createdAt)) {
      setRecvState("error");
      setRecvError("This clip has expired (5 minute limit). Ask the sender for a fresh link.");
      return;
    }
    recvStartedRef.current = true;
    setRecvState("connecting");
    receivePayload(parsed.peerId, {
      onProgress: (got, total) => {
        setRecvState("receiving");
        setRecvProgress(total > 0 ? Math.round((got / total) * 100) : 0);
      },
    })
      .then(async (payload) => {
        setRecvState("decrypting");
        try {
          const text = await decryptPayload(parsed.keyB64, payload);
          payload.fill(0);
          setReceivedText(text);
          setRecvState("done");
        } catch {
          setRecvState("error");
          setRecvError(
            "Could not decrypt this clip. The link may be damaged or the key is wrong. Ask the sender for a fresh link.",
          );
        }
      })
      .catch((e: Error) => {
        setRecvState("error");
        setRecvError(e.message);
      });
  }, []);

  // Countdown + auto-expire for the sender.
  useEffect(() => {
    if (!createdAt || !["waiting", "sending", "delivered"].includes(sendState)) return;
    const tick = () => {
      const left = msRemaining(createdAt);
      setRemaining(left);
      if (left <= 0) wipeSender("expired");
    };
    tick();
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  }, [createdAt, sendState, wipeSender]);

  // Wipe on tab close / navigation away.
  useEffect(() => {
    const onUnload = () => {
      senderRef.current?.destroy();
      payloadRef.current?.fill(0);
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, []);

  async function createLink() {
    const text = textareaRef.current?.value ?? "";
    const check = validateText(text);
    if (!check.ok) {
      setSendError(check.error);
      setSendState("error");
      return;
    }
    setSendError("");
    setSendState("encrypting");
    try {
      const { keyB64, payload } = await encryptText(text);
      payloadRef.current = payload;
      const now = Date.now();
      const handle = await startSender(payload, {
        onReceiverConnected: () => setSendState("sending"),
        onProgress: (sent, total) =>
          setSendProgress(total > 0 ? Math.round((sent / total) * 100) : 0),
        onDelivered: () => setSendState("delivered"),
        onError: (m) => {
          setSendError(m);
        },
      });
      senderRef.current = handle;
      setCreatedAt(now);
      setRemaining(EXPIRY_MS);
      setShareLink(buildShareLink(window.location.origin, handle.peerId, keyB64, now));
      setCode(shortCode(handle.peerId));
      setSendState("waiting");
      // Clear the plaintext from the visible textarea once encrypted.
      if (textareaRef.current) textareaRef.current.value = "";
      setCharCount(0);
    } catch (e) {
      setSendState("error");
      setSendError(e instanceof Error ? e.message : "Could not create the link. Try again.");
    }
  }

  async function copyText(value: string, setFlag: (b: boolean) => void) {
    try {
      await navigator.clipboard.writeText(value);
      setFlag(true);
      setTimeout(() => setFlag(false), 2000);
    } catch {
      setFlag(false);
    }
  }

  const overLimit = charCount > MAX_CHARS;
  const active = ["waiting", "sending", "delivered"].includes(sendState);

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-6 sm:py-10">
      <header className="mb-6 text-center">
        <h1 className="text-3xl font-bold sm:text-4xl">📋 Online Clipboard</h1>
        <p className="mt-2 text-sm text-[var(--muted)] sm:text-base">
          Send up to <strong className="text-[var(--text)]">2,000,000 characters</strong> with
          end-to-end encryption. Nothing is stored on a server. Auto-deletes in{" "}
          <strong className="text-[var(--text)]">5 minutes</strong>.
        </p>
      </header>

      {mode === "send" && (
        <section aria-label="Send text">
          {!active && sendState !== "expired" && sendState !== "deleted" && (
            <>
              <label htmlFor="clip-input" className="mb-2 block text-sm font-medium">
                Paste your text
              </label>
              <textarea
                id="clip-input"
                ref={textareaRef}
                rows={10}
                placeholder="Paste or type here… (up to 2,000,000 characters)"
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-base outline-none focus:border-[var(--accent)]"
                onChange={(e) => setCharCount(e.target.value.length)}
              />
              <div className="mt-2 flex items-center justify-between text-sm">
                <span className={overLimit ? "font-semibold text-[var(--danger)]" : "text-[var(--muted)]"}>
                  {charCount.toLocaleString()} / {MAX_CHARS.toLocaleString()} characters
                </span>
                {charCount > 0 && (
                  <button
                    type="button"
                    className="text-[var(--muted)] underline"
                    onClick={() => {
                      if (textareaRef.current) textareaRef.current.value = "";
                      setCharCount(0);
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
              {sendError && (
                <p role="alert" className="mt-3 rounded-lg bg-red-950 p-3 text-sm text-red-200">
                  {sendError}
                </p>
              )}
              <button
                type="button"
                disabled={sendState === "encrypting" || charCount === 0 || overLimit}
                onClick={createLink}
                className="mt-4 w-full rounded-xl bg-[var(--accent)] px-4 py-3 text-lg font-semibold text-black disabled:opacity-40"
              >
                {sendState === "encrypting" ? "Encrypting…" : "🔒 Create encrypted link"}
              </button>
            </>
          )}

          {active && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <div className="flex items-center justify-between">
                <p className="font-semibold">
                  {sendState === "waiting" && "⏳ Waiting for receiver…"}
                  {sendState === "sending" && `📤 Sending… ${sendProgress}%`}
                  {sendState === "delivered" && "✅ Delivered to receiver"}
                </p>
                <p
                  aria-label="Time until auto-delete"
                  className={`rounded-full px-3 py-1 font-mono text-sm font-bold ${
                    remaining < 60_000 ? "bg-red-950 text-red-200" : "bg-green-950 text-green-200"
                  }`}
                >
                  🗑 {formatCountdown(remaining)}
                </p>
              </div>

              {sendState === "sending" && (
                <div className="mt-3 h-3 overflow-hidden rounded-full bg-[var(--border)]">
                  <div
                    className="h-full bg-[var(--accent)] transition-all"
                    style={{ width: `${sendProgress}%` }}
                  />
                </div>
              )}

              <label htmlFor="share-link" className="mt-4 block text-sm font-medium">
                Share this link (code: <span className="font-mono font-bold">{code}</span>)
              </label>
              <div className="mt-1 flex gap-2">
                <input
                  id="share-link"
                  readOnly
                  value={shareLink}
                  onFocus={(e) => e.target.select()}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 font-mono text-xs"
                />
                <button
                  type="button"
                  onClick={() => copyText(shareLink, setLinkCopied)}
                  className="shrink-0 rounded-lg bg-[var(--accent)] px-4 py-2 font-semibold text-black"
                >
                  {linkCopied ? "Copied ✓" : "Copy link"}
                </button>
              </div>

              <p className="mt-3 text-sm text-[var(--muted)]">
                ⚠️ <strong className="text-[var(--text)]">Keep this tab open</strong> until the
                receiver gets it — your text lives only in this tab, never on a server. That is
                the trade-off of zero backend storage. The clip auto-deletes when the timer hits
                zero.
              </p>

              <button
                type="button"
                onClick={() => wipeSender("deleted")}
                className="mt-4 w-full rounded-xl bg-[var(--danger)] px-4 py-3 font-semibold text-white"
              >
                🗑 Delete now — destroy this clip completely
              </button>
              <p className="mt-2 text-xs text-[var(--muted)]">
                Deleting destroys the clip here and breaks the link. Honest limit: if the receiver
                already received a copy on their device, that copy cannot be recalled.
              </p>
            </div>
          )}

          {(sendState === "expired" || sendState === "deleted") && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 text-center">
              <p className="text-4xl">{sendState === "expired" ? "⌛" : "🗑"}</p>
              <p className="mt-2 font-semibold">
                {sendState === "expired"
                  ? "Clip expired and was deleted."
                  : "Clip deleted completely."}
              </p>
              <p className="mt-1 text-sm text-[var(--muted)]">
                The link no longer works and nothing was ever stored on a server.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSendState("idle");
                  setSendError("");
                  setSendProgress(0);
                }}
                className="mt-4 rounded-xl bg-[var(--accent)] px-6 py-3 font-semibold text-black"
              >
                Send another clip
              </button>
            </div>
          )}
        </section>
      )}

      {mode === "receive" && (
        <section aria-label="Receive text">
          {(recvState === "connecting" || recvState === "receiving" || recvState === "decrypting") && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 text-center">
              <p className="font-semibold">
                {recvState === "connecting" && "🔗 Connecting to sender…"}
                {recvState === "receiving" && `📥 Receiving encrypted clip… ${recvProgress}%`}
                {recvState === "decrypting" && "🔓 Decrypting in your browser…"}
              </p>
              {recvState === "receiving" && (
                <div className="mx-auto mt-4 h-3 max-w-sm overflow-hidden rounded-full bg-[var(--border)]">
                  <div
                    className="h-full bg-[var(--accent)] transition-all"
                    style={{ width: `${recvProgress}%` }}
                  />
                </div>
              )}
              <p className="mt-3 text-sm text-[var(--muted)]">
                The sender must keep their tab open. Nothing passes through a server.
              </p>
            </div>
          )}

          {recvState === "done" && (
            <div>
              <p className="mb-2 font-semibold">✅ Received &amp; decrypted ({receivedText.length.toLocaleString()} characters)</p>
              <textarea
                readOnly
                rows={12}
                value={receivedText}
                aria-label="Received text"
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-base"
              />
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => copyText(receivedText, setTextCopied)}
                  className="flex-1 rounded-xl bg-[var(--accent)] px-4 py-3 font-semibold text-black"
                >
                  {textCopied ? "Copied ✓" : "📋 Copy text"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setReceivedText("");
                    setRecvState("idle");
                    setMode("send");
                    window.history.replaceState(null, "", window.location.pathname);
                  }}
                  className="flex-1 rounded-xl bg-[var(--danger)] px-4 py-3 font-semibold text-white"
                >
                  🗑 Delete from this device
                </button>
              </div>
            </div>
          )}

          {recvState === "error" && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 text-center">
              <p className="text-4xl">🚫</p>
              <p role="alert" className="mt-2 font-semibold">{recvError}</p>
              <button
                type="button"
                onClick={() => {
                  setMode("send");
                  setRecvState("idle");
                  window.history.replaceState(null, "", window.location.pathname);
                }}
                className="mt-4 rounded-xl bg-[var(--accent)] px-6 py-3 font-semibold text-black"
              >
                Send your own clip
              </button>
            </div>
          )}
        </section>
      )}

      <section aria-label="How privacy works" className="mt-8 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 text-sm leading-relaxed text-[var(--muted)]">
        <h2 className="mb-2 text-base font-semibold text-[var(--text)]">🔐 How your privacy works here</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>Your text is <strong className="text-[var(--text)]">never uploaded to a server</strong>. There is no database and no backend storage at all.</li>
          <li>It is encrypted in your browser with <strong className="text-[var(--text)]">AES-GCM 256-bit</strong> (Web Crypto) before it moves anywhere.</li>
          <li>The decryption key lives <strong className="text-[var(--text)]">only in the share link after the #</strong> — browsers never send that part to any server.</li>
          <li>The encrypted bytes travel <strong className="text-[var(--text)]">directly browser-to-browser</strong> (WebRTC). A public PeerJS broker only introduces the two browsers; it sees connection metadata, never your content or key.</li>
          <li>The clip <strong className="text-[var(--text)]">auto-deletes in 5 minutes</strong>, or instantly with Delete now. After that the link is dead.</li>
          <li>Anyone with the full link can read the clip until it expires — share it only with your receiver.</li>
        </ul>
      </section>

      <footer className="mt-6 text-center text-xs text-[var(--muted)]">
        No accounts. No tracking. No storage. Keep the sender tab open until delivery.
      </footer>
    </main>
  );
}
