# Deploying the Telegram Clone

## ⚠️ Read this first — what this app needs

This is a **stateful real-time server**, not a static site or a set of serverless
functions. It needs:

1. A **always-on Node process** that holds **WebSocket** connections (live chat).
2. A **writable, persistent filesystem** for the JSON store, uploads and VAPID keys.

That has a big consequence for **Vercel**:

| Capability               | Render (Web Service) | Vercel (Serverless) |
|--------------------------|:--------------------:|:-------------------:|
| Long-lived WebSockets    | ✅ yes               | ❌ no               |
| Always-on Node process   | ✅ yes               | ❌ functions only   |
| Writable persistent disk | ✅ (paid disk)       | ❌ read-only / /tmp |

**➡️ You cannot run this backend on Vercel.** Vercel can only host the **static
frontend**, which must then talk to a backend hosted somewhere that supports
WebSockets — like Render.

---

## ✅ Option A (recommended): everything on Render

The whole app — frontend, API and WebSocket — runs as one Render **Web Service**.

### Steps
1. Push this repo to GitHub.
2. Go to **https://render.com → New + → Blueprint**, pick the repo. Render reads
   [`render.yaml`](render.yaml) and creates the service. (Or **New + → Web Service**
   and set Build = `npm install`, Start = `npm start`.)
3. Set environment variables (the blueprint sets `JWT_SECRET` automatically):
   - `JWT_SECRET` — long random string (required).
   - `VAPID_SUBJECT` — `mailto:you@example.com` (for push).
4. Deploy. Your app is live at `https://<name>.onrender.com`.

Because the frontend and backend share one origin, **no extra config is needed** —
`window.TG_API_BASE` stays empty and everything (API, WebSocket, uploads, push)
just works.

### Make data survive restarts
Render's **free** plan has an **ephemeral disk** (data resets on each deploy and
when the free instance spins down). To keep accounts/messages/uploads:
1. Upgrade the service to a paid instance.
2. In [`render.yaml`](render.yaml), uncomment the `disk:` block (mount `/data`).
3. Add env var `DATA_DIR=/data`.

---

## 🔵 Option B: static frontend on Vercel + backend on Render

Use this only if you specifically want the UI on Vercel. The backend **still runs
on Render** (Option A) — Vercel just serves the static files.

### 1. Deploy the backend on Render
Do **Option A** above. Note its URL, e.g. `https://tg-api.onrender.com`. Then add:
- `CORS_ORIGIN = https://<your-project>.vercel.app` (your Vercel URL).

### 2. Point the frontend at the backend
In [`public/index.html`](public/index.html), set the base URL:
```html
<script>window.TG_API_BASE = "https://tg-api.onrender.com";</script>
```
This makes the frontend send API calls, WebSocket connections, uploads and push to
the Render backend.

### 3. Deploy the frontend on Vercel
- **https://vercel.com → New Project**, import the repo.
- Vercel reads [`vercel.json`](vercel.json): no build, serves the `public/` folder.
  (Or in the dashboard set **Root Directory = `public`**, framework **Other**.)
- Deploy → live at `https://<your-project>.vercel.app`.

### Gotchas for the split setup
- The Render free instance **sleeps after inactivity**; the first request (and the
  first WebSocket connect) wakes it with a few seconds' delay.
- Push notifications work because the service worker (`/sw.js`) is served by Vercel
  while the VAPID key + delivery come from the Render backend.
- Keep `CORS_ORIGIN` in sync with your exact Vercel URL.

---

## Environment variables

| Var            | Required | Purpose                                                        |
|----------------|:--------:|----------------------------------------------------------------|
| `JWT_SECRET`   | ✅       | Signs auth tokens. Use a long random string.                   |
| `PORT`         | auto     | Set by the host; defaults to 3000 locally.                     |
| `DATA_DIR`     | —        | Persistent storage path (e.g. `/data`). Defaults to `./data`.  |
| `VAPID_SUBJECT`| —        | Contact for Web Push, e.g. `mailto:you@example.com`.           |
| `CORS_ORIGIN`  | split only | Frontend origin allowed to call the API (Option B), or `*`.  |

See [`.env.example`](.env.example) for a template.

---

## TL;DR
- **Just want it live?** → Render, one service, Option A. Done.
- **Must use Vercel?** → Vercel hosts only the static UI; the backend lives on
  Render (Option B) with `TG_API_BASE` + `CORS_ORIGIN` set.
- **Vercel-only (no Render)?** → not possible without re-architecting to serverless
  + a hosted realtime service (Ably/Pusher) + a database + blob storage.
