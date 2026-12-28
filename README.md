# Online Clipboard

Send up to **2,000,000 characters** of text with a **6-digit code**.
Text is **encrypted in your browser**; only encrypted bytes are held in
**Redis (Upstash) for a maximum of 5 minutes**, then **auto-deleted**.

Live: https://online-clipboard-work.vercel.app

## How it works

1. Sender pastes text (live character count, hard limit 2,000,000) and
   clicks **Get my 6-digit code**.
2. The browser derives an **AES-GCM 256-bit** key from the code
   (PBKDF2-HMAC-SHA-256, 600,000 iterations, random 16-byte salt) and
   encrypts the text. The code is the password — the key itself is never
   transmitted.
3. The **ciphertext only** is uploaded in 256 KB chunks to API routes
   (`app/api/clips/...`) that hold it in **Redis (Upstash)** under
   `clip:<code>:*` keys, every key with a TTL aligned to the clip's
   5-minute expiry. If the code collides with a live clip, the server
   returns 409 (atomic `SET NX`) and the sender automatically regenerates
   a code and re-encrypts. Redis is shared across serverless instances —
   per-instance RAM was tried first and failed real two-tab tests on
   Vercel, because upload and download landed on different instances.
4. Receiver opens the site, taps **Enter code**, types the 6 digits, and
   clicks **Receive text**. The server marks the clip claimed by the first
   receiver (claim token kept in that tab's sessionStorage for retries);
   later receivers get an "already received" error. Chunks download with
   progress and decryption happens in the receiver's browser. One tap
   copies; **Delete everywhere** wipes the server copy too.
5. The clip **self-destructs exactly 5 minutes after creation** (countdown
   shown, lazy expiry on every access), or instantly via **Delete now**.
   After that the code returns 404. The sender can close their tab after
   upload and sees claimed/downloaded status while it stays open.

## Privacy model

- Plaintext and the code-derived key never leave the browsers.
- The server and Redis see the **code** (it is the lookup id), the
  **salt**, and the **ciphertext size** — never plaintext or the key.
  They cannot read clips.
- Ciphertext lives in Redis (Upstash) with a hard 5-minute TTL on every
  key (`clip:<code>:meta`, `:chunk:<i>`, `:claim`, `:uploaded`,
  `:fetched`); expiry deletes it automatically and **Delete now** removes
  all keys instantly. No localStorage/cookies hold clip content (only the
  receiver's claim token in sessionStorage).
- Without `REDIS_URL` (local dev/tests) the app falls back to an
  in-memory store with the same contract.
- A 6-digit code has 1,000,000 possibilities. PBKDF2 (600k rounds) makes
  guessing slow, the clip lives 5 minutes, and only the first receiver can
  claim it — but **anyone with the code in time can receive the clip
  once**. Share it only with your receiver.
- A copy already received on another device cannot be recalled.

## Tech stack

- **Next.js 15 + TypeScript + Tailwind CSS 4** (client UI + API routes)
- **Web Crypto API** (PBKDF2 + AES-GCM 256, in-browser)
- **Redis store** (`lib/store.ts`, `redis` client via `REDIS_URL`; shared
  async contract with an in-memory fallback, both unit-tested — Redis
  against a fake client with NX/PX semantics and an injected clock)
- **Vitest** unit tests (crypto, code, chunking, store create/collision/
  round-trip/expiry/delete/claim/size caps)

API: `POST /api/clips` (create, 409 on collision) ·
`PUT|GET /api/clips/:code/chunks/:index` (ciphertext chunk; GET needs
`x-claim-token`) · `GET /api/clips/:code` (meta) ·
`POST /api/clips/:code/claim` (first-receiver claim) ·
`DELETE /api/clips/:code` (wipe now). Chunk size 256 KB stays under
Vercel function body limits; total ciphertext is capped consistent with
the 2M-character limit.

## Run locally

```bash
npm install
npm run dev     # http://localhost:3000
npm test        # unit tests
npm run build   # production build
```

## Deploy

GitHub repo: `lakshminiranjan/Online-clipboard-work`. Vercel imports it
(framework preset: Next.js); pushes to `main` deploy automatically to
https://online-clipboard-work.vercel.app. Production/preview need
`REDIS_URL`, provided by the Upstash Redis integration connected to the
Vercel project — see `.env.example` (names only).

## Limitations

- Clips depend on Redis availability; if Redis is unreachable the API
  returns a server error and no clip is created.
- 2,000,000 characters ≈ 2–6 MB encrypted depending on characters;
  upload/download speed depends on both connections. Progress bars show
  status on both sides.
