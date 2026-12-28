"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  MAX_CHARS,
  EXPIRY_MS,
  validateText,
  encryptTextWithCode,
  decryptPayloadWithCode,
  buildShareLink,
  parseShareLink,
  normalizeCode,
  isValidCode,
  formatCountdown,
  msRemaining,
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
  const [code, setCode] = useState("");
  const [shareLink, setShareLink] = useState("");
  const [createdAt, setCreatedAt] = useState(0);
  const [remaining, setRemaining] = useState(EXPIRY_MS);
  const [sendProgress, setSendProgress] = useState(0);
  const [sendError, setSendError] = useState("");
  const [codeCopied, setCodeCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const senderRef = useRef<SenderHandle | null>(null);

  // ---- receiver ----
  const [recvCode, setRecvCode] = useState("");
  const [recvState, setRecvState] = useState<RecvState>("idle");
  const [recvStatus, setRecvStatus] = useState("");
  const [recvProgress, setRecvProgress] = useState(0);
  const [recvError, setRecvError] = useState("");
  const [receivedText, setReceivedText] = useState("");
  const [textCopied, setTextCopied] = useState(false);

  const wipeSender = useCallback((next: SendState) => {
    senderRef.current?.destroy(); // also zero-fills the encrypted payload
    senderRef.current = null;
    if (textareaRef.current) textareaRef.current.value = "";
    setCharCount(0);
    setCode("");
    setShareLink("");
    setSendState(next);
  }, []);

  const receive = useCallback(async (rawCode: string) => {
    const c = normalizeCode(rawCode);
    if (!isValidCode(c)) {
      setRecvState("error");
      setRecvError("Enter the 6-digit code from the sender.");
      return;
    }
    setRecvError("");
    setRecvProgress(0);
    setRecvState("connecting");
    setRecvStatus("Finding sender…");
    try {
      const { payload, saltB64 } = await receivePayload(c, {
        onStatus: setRecvStatus,
        onProgress: (got, total) => {
          setRecvState("receiving");
          setRecvProgress(total > 0 ? Math.round((got / total) * 100) : 0);
        },
      });
      setRecvState("decrypting");
      try {
        const text = await decryptPayloadWithCode(c, saltB64, payload);
        payload.fill(0);
        setReceivedText(text);
        setRecvState("done");
      } catch {
        setRecvState("error");
        setRecvError(
          "Received the clip but could not decrypt it — the code does not match. Check the code and try again.",
        );
      }
    } catch (e) {
      setRecvState("error");
      setRecvError(e instanceof Error ? e.message : "Could not receive. Try again.");
    }
  }, []);

  // Convenience link (#c=123456) pre-fills the code and starts receiving.
  useEffect(() => {
    if (!window.location.hash) return;
    const parsed = parseShareLink(window.location.hash);
    if ("code" in parsed) {
      setMode("receive");
      setRecvCode(parsed.code);
      void receive(parsed.code);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    const onUnload = () => senderRef.current?.destroy();
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, []);

  async function createCode() {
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
      // Encryption key is derived from the code; if the code collides on
      // the broker, startSender regenerates a code and re-encrypts.
      const handle = await startSender(
        (c) => encryptTextWithCode(text, c),
        {
          onReceiverConnected: () => setSendState("sending"),
          onProgress: (sent, total) =>
            setSendProgress(total > 0 ? Math.round((sent / total) * 100) : 0),
          onDelivered: () => setSendState("delivered"),
          onError: (m) => setSendError(m),
        },
      );
      senderRef.current = handle;
      setCreatedAt(Date.now());
      setRemaining(EXPIRY_MS);
      setCode(handle.code);
      setShareLink(buildShareLink(window.location.origin, handle.code));
      setSendState("waiting");
      if (textareaRef.current) textareaRef.current.value = "";
      setCharCount(0);
    } catch (e) {
      setSendState("error");
      setSendError(e instanceof Error ? e.message : "Could not create a code. Try again.");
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
  const recvBusy = ["connecting", "receiving", "decrypting"].includes(recvState);

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-6 sm:py-10">
      <header className="mb-6 text-center">
        <h1 className="text-3xl font-bold sm:text-4xl">📋 Online Clipboard</h1>
        <p className="mt-2 text-sm text-[var(--muted)] sm:text-base">
          Send up to <strong className="text-[var(--text)]">2,000,000 characters</strong> with a{" "}
          <strong className="text-[var(--text)]">6-digit code</strong>. End-to-end encrypted,
          nothing stored on a server, auto-deletes in{" "}
          <strong className="text-[var(--text)]">5 minutes</strong>.
        </p>
      </header>

      <div className="mb-6 grid grid-cols-2 gap-2" role="tablist" aria-label="Send or receive">
        {(
          [
            ["send", "📤 Send text"],
            ["receive", "📥 Enter code"],
          ] as [Mode, string][]
        ).map(([m, label]) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            onClick={() => setMode(m)}
            className={`rounded-xl px-4 py-3 text-base font-semibold ${
              mode === m
                ? "bg-[var(--accent)] text-black"
                : "border border-[var(--border)] bg-[var(--surface)] text-[var(--muted)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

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
                onClick={createCode}
                className="mt-4 w-full rounded-xl bg-[var(--accent)] px-4 py-3 text-lg font-semibold text-black disabled:opacity-40"
              >
                {sendState === "encrypting" ? "Encrypting…" : "🔒 Get my 6-digit code"}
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

              <p className="mt-4 text-center text-sm text-[var(--muted)]">
                Share this code — receiver opens this site and enters it:
              </p>
              <p
                aria-label={`Your code is ${code.split("").join(" ")}`}
                className="my-2 text-center font-mono text-6xl font-bold tracking-[0.2em] sm:text-7xl"
              >
                {code}
              </p>
              <button
                type="button"
                onClick={() => copyText(code, setCodeCopied)}
                className="w-full rounded-xl bg-[var(--accent)] px-4 py-3 font-semibold text-black"
              >
                {codeCopied ? "Code copied ✓" : "📋 Copy code"}
              </button>

              {sendState === "sending" && (
                <div className="mt-3 h-3 overflow-hidden rounded-full bg-[var(--border)]">
                  <div
                    className="h-full bg-[var(--accent)] transition-all"
                    style={{ width: `${sendProgress}%` }}
                  />
                </div>
              )}
              {sendError && (
                <p role="alert" className="mt-3 rounded-lg bg-red-950 p-3 text-sm text-red-200">
                  {sendError}
                </p>
              )}

              <div className="mt-4 flex items-center gap-2 text-sm">
                <span className="shrink-0 text-[var(--muted)]">Or send a link:</span>
                <input
                  readOnly
                  value={shareLink}
                  aria-label="Share link"
                  onFocus={(e) => e.target.select()}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2 font-mono text-xs"
                />
                <button
                  type="button"
                  onClick={() => copyText(shareLink, setLinkCopied)}
                  className="shrink-0 rounded-lg border border-[var(--border)] px-3 py-2 font-semibold"
                >
                  {linkCopied ? "Copied ✓" : "Copy"}
                </button>
              </div>

              <p className="mt-3 text-sm text-[var(--muted)]">
                ⚠️ <strong className="text-[var(--text)]">Keep this tab open</strong> until the
                receiver gets it — your text lives only in this tab, never on a server. The code
                is the password: anyone with it can receive the clip{" "}
                <strong className="text-[var(--text)]">once</strong> (first receiver locks it)
                within 5 minutes, so share it only with your receiver.
              </p>

              <button
                type="button"
                onClick={() => wipeSender("deleted")}
                className="mt-4 w-full rounded-xl bg-[var(--danger)] px-4 py-3 font-semibold text-white"
              >
                🗑 Delete now — destroy this clip completely
              </button>
              <p className="mt-2 text-xs text-[var(--muted)]">
                Deleting destroys the clip here and kills the code. Honest limit: if the receiver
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
                The code no longer works and nothing was ever stored on a server.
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
        <section aria-label="Receive text with code">
          {recvState !== "done" && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
              <label htmlFor="code-input" className="block text-center text-sm font-medium">
                Enter the 6-digit code from the sender
              </label>
              <input
                id="code-input"
                value={recvCode}
                onChange={(e) => setRecvCode(normalizeCode(e.target.value).slice(0, 6))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !recvBusy) void receive(recvCode);
                }}
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="000000"
                aria-label="6-digit code"
                className="mx-auto mt-3 block w-full max-w-xs rounded-xl border border-[var(--border)] bg-[var(--bg)] p-3 text-center font-mono text-5xl font-bold tracking-[0.25em] outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                disabled={recvBusy || !isValidCode(recvCode)}
                onClick={() => void receive(recvCode)}
                className="mt-4 w-full rounded-xl bg-[var(--accent)] px-4 py-3 text-lg font-semibold text-black disabled:opacity-40"
              >
                {recvBusy ? "Receiving…" : "📥 Receive text"}
              </button>

              {recvBusy && (
                <div className="mt-4 text-center">
                  <p className="font-semibold" aria-live="polite">
                    {recvState === "decrypting"
                      ? "🔓 Decrypting in your browser…"
                      : recvState === "receiving"
                        ? `📥 Receiving encrypted clip… ${recvProgress}%`
                        : `🔗 ${recvStatus || "Connecting…"}`}
                  </p>
                  {recvState === "receiving" && (
                    <div className="mx-auto mt-3 h-3 max-w-sm overflow-hidden rounded-full bg-[var(--border)]">
                      <div
                        className="h-full bg-[var(--accent)] transition-all"
                        style={{ width: `${recvProgress}%` }}
                      />
                    </div>
                  )}
                  <p className="mt-2 text-sm text-[var(--muted)]">
                    The sender must keep their tab open. If a direct connection is blocked, an
                    encrypted relay path is used automatically.
                  </p>
                </div>
              )}

              {recvState === "error" && (
                <div className="mt-4 text-center">
                  <p role="alert" className="rounded-lg bg-red-950 p-3 text-sm text-red-200">
                    {recvError}
                  </p>
                  <button
                    type="button"
                    onClick={() => void receive(recvCode)}
                    disabled={!isValidCode(recvCode)}
                    className="mt-3 rounded-xl bg-[var(--accent)] px-6 py-3 font-semibold text-black disabled:opacity-40"
                  >
                    ↻ Retry with this code
                  </button>
                </div>
              )}
            </div>
          )}

          {recvState === "done" && (
            <div>
              <p className="mb-2 font-semibold">
                ✅ Received &amp; decrypted ({receivedText.length.toLocaleString()} characters)
              </p>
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
                    setRecvCode("");
                    setRecvState("idle");
                    window.history.replaceState(null, "", window.location.pathname);
                  }}
                  className="flex-1 rounded-xl bg-[var(--danger)] px-4 py-3 font-semibold text-white"
                >
                  🗑 Delete from this device
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      <section
        aria-label="How privacy works"
        className="mt-8 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 text-sm leading-relaxed text-[var(--muted)]"
      >
        <h2 className="mb-2 text-base font-semibold text-[var(--text)]">
          🔐 How your privacy works here
        </h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Your text is <strong className="text-[var(--text)]">never uploaded to a server</strong>.
            There is no database and no backend storage at all.
          </li>
          <li>
            The <strong className="text-[var(--text)]">6-digit code is the password</strong>: the
            AES-GCM 256-bit encryption key is derived from it in your browser (PBKDF2, 600,000
            rounds) and never transmitted.
          </li>
          <li>
            Encrypted bytes travel <strong className="text-[var(--text)]">browser-to-browser</strong>{" "}
            (WebRTC). If NAT/firewalls block a direct path, a public relay forwards the{" "}
            <strong className="text-[var(--text)]">encrypted bytes only</strong> — it cannot read
            them. A PeerJS broker only introduces the two browsers.
          </li>
          <li>
            Honest limit: a 6-digit code has 1,000,000 possibilities. Slow key derivation, the
            5-minute life, and <strong className="text-[var(--text)]">first-receiver lock</strong>{" "}
            (only one receive, then the code is dead to others) protect it — but anyone you give
            the code to can receive the clip once. Share it only with your receiver.
          </li>
          <li>
            The clip <strong className="text-[var(--text)]">auto-deletes in 5 minutes</strong>, or
            instantly with Delete now. After that the code is dead.
          </li>
        </ul>
      </section>

      <footer className="mt-6 text-center text-xs text-[var(--muted)]">
        No accounts. No tracking. No storage. Keep the sender tab open until delivery.
      </footer>
    </main>
  );
}
