# Online Clipboard

Send up to **2,000,000 characters** of text with a **6-digit code**,
**end-to-end encryption**, **zero backend storage**, and **automatic
deletion after 5 minutes**.

Live: https://online-clipboard-work.vercel.app

## How it works

1. Sender pastes text (live character count, hard limit 2,000,000) and
   clicks **Get my 6-digit code**.
2. The browser derives an **AES-GCM 256-bit** key from the code
   (PBKDF2-HMAC-SHA-256, 600,000 iterations, random 16-byte salt) and
   encrypts the text. The code is the password — the key itself is never
   transmitted.
3. Receiver opens the site, taps **Enter code**, types the 6 digits, and
   clicks **Receive text**. The peer id is derived deterministically from
   the code, so the receiver finds the sender from the code alone. (An
   optional share link carrying the code in its `#` fragment is also
   offered as a convenience.)
4. The two browsers connect **peer-to-peer** via WebRTC (PeerJS public
   broker = signaling/introduction only). Encrypted bytes stream in
   16 KB chunks with progress on both sides; the salt travels in the meta
   message; decryption happens in the receiver's browser. One tap copies.
5. Only the **first receiver** is accepted — later connections are refused,
   so the code can be used once. If the code collides with another live
   clip on the broker, the sender automatically regenerates a fresh code
   and re-encrypts.
6. The clip **self-destructs 5 minutes after creation** (countdown shown),
   or instantly via **Delete now**. After that the code is dead.

### Reachability (NAT / TURN)

Direct WebRTC fails behind some NATs/firewalls ("Could not reach the
sender"). ICE is therefore configured with Google STUN **plus a free
public TURN relay** (OpenRelay: `turn:openrelay.metered.ca:80` and
`:443`, including TCP). When a direct path is blocked, the relay forwards
the traffic — but only the already AES-GCM-encrypted bytes; it cannot read
them. Receiver errors distinguish wrong/expired code, timeout, and
connection failure, with a retry button and live connecting status.

### The trade-offs (by design, stated in the UI)

- Because nothing is stored on a server, **the sender's tab must stay
  open** until the receiver gets the clip.
- A 6-digit code has 1,000,000 possibilities. PBKDF2 (600k rounds) makes
  guessing slow, the clip lives 5 minutes, and only the first receiver is
  accepted — but **anyone with the code in time can receive the clip
  once**. Share it only with your receiver.
- A copy already received on another device cannot be recalled.

## Privacy model

- No database, no API routes storing content, no localStorage/cookies.
- Plaintext exists only in the two browsers' memory.
- Key derived from the code in each browser; never transmitted. The
  PeerJS broker sees peer ids (containing the code) and connection
  metadata, never content. The TURN relay, when used, sees encrypted
  bytes and metadata only.
- WebRTC data channel is itself DTLS-encrypted; AES-GCM adds an
  application layer keyed from the code.

## Tech stack

- **Next.js 15 + TypeScript + Tailwind CSS 4** (static/client-only pages)
- **PeerJS** (WebRTC data channel, public broker for signaling,
  STUN + OpenRelay TURN for ICE)
- **Web Crypto API** (PBKDF2 + AES-GCM 256)
- **Vitest** unit tests (code generation, key derivation round-trip,
  wrong-code failure, first-receiver lock, chunking, 2M limit, expiry)

## Run locally

```bash
npm install
npm run dev     # http://localhost:3000
npm test        # unit tests
npm run build   # production build
```

## Deploy

GitHub repo: `lakshminiranjan/Online-clipboard-work`. Vercel imports it
(framework preset: Next.js, no env vars needed); pushes to `main` deploy
automatically to https://online-clipboard-work.vercel.app. No environment
variables or secrets are required — see `.env.example`.

## Limitations

- Sender tab must stay open until delivery (zero-storage trade-off).
- The free OpenRelay TURN is a public best-effort service; very strict
  networks may still block WebRTC entirely.
- 2,000,000 characters ≈ 2 MB+ encrypted; transfer speed depends on both
  connections (relay path is slower). Progress bars show status.
