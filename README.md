# Online Clipboard

Send up to **2,000,000 characters** of text with **end-to-end encryption**,
**zero backend storage**, and **automatic deletion after 5 minutes**.

Live: https://online-clipboard-work.vercel.app (after deployment)

## How it works

1. Sender pastes text (live character count, hard limit 2,000,000) and clicks
   **Create encrypted link**.
2. The browser encrypts the text with **AES-GCM 256-bit** (Web Crypto API).
   The key is placed only in the share link's URL fragment (`#k=...`) —
   fragments are never sent to any server.
3. The receiver opens the link. The two browsers connect **peer-to-peer**
   via WebRTC (PeerJS public cloud broker is used for signaling/introduction
   only; it sees connection metadata, never content or the key).
4. Encrypted bytes stream in 16 KB chunks with progress bars on both sides,
   then decrypt in the receiver's browser. One tap copies the text.
5. The clip **self-destructs 5 minutes after creation** (countdown shown),
   or instantly via **Delete now**. After that the link is dead.

### The trade-off (by design)

Because nothing is stored on a server, **the sender's tab must stay open**
until the receiver gets the clip. If the sender closes the tab, deletes, or
lets the 5 minutes expire, the link stops working. A copy already received
on another device cannot be recalled — the UI says this plainly.

## Privacy model

- No database, no API routes storing content, no localStorage/cookies for clips.
- Plaintext exists only in the two browsers' memory.
- Key never leaves the link fragment.
- WebRTC data channel is itself DTLS-encrypted; AES-GCM adds an
  application layer so even the transport path only ever carries ciphertext
  keyed from the fragment.
- Anyone holding the full link can read the clip until expiry — treat the
  link like the content.

## Tech stack

- **Next.js 15 + TypeScript + Tailwind CSS 4** (static/client-only pages)
- **PeerJS** (WebRTC data channel, public broker for signaling)
- **Web Crypto API** (AES-GCM 256)
- **Vitest** unit tests (crypto round-trip, chunking, 2M limit, expiry, links)

## Run locally

```bash
npm install
npm run dev     # http://localhost:3000
npm test        # unit tests
npm run build   # production build
```

## Deploy

### GitHub

```bash
git init
git add -A
git commit -m "Online Clipboard: E2E encrypted, zero-storage, 5-min expiry"
git branch -M main
git remote add origin https://github.com/lakshminiranjan/Online-clipboard-work.git
git push -u origin main
```

(Repo `Online-clipboard-work` must exist and be selected for Muse GitHub App
access if pushing through Muse.)

### Vercel

Import the GitHub repo in Vercel (framework preset: Next.js, no env vars
needed), or with the CLI:

```bash
npx vercel --prod
```

Pushes to `main` then deploy automatically. No environment variables or
secrets are required — see `.env.example`.

## Limitations

- Sender tab must stay open until delivery (zero-storage trade-off).
- Both peers need WebRTC; strict corporate NATs may block peer connections
  (no TURN relay is configured, to keep it free and serverless).
- 2,000,000 characters ≈ 2 MB+ encrypted; transfer speed depends on both
  connections. Progress bars show status on both sides.
