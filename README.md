# Telegram Clone

A real-time, Telegram-styled chat application — full stack, no build step.

![stack](https://img.shields.io/badge/stack-Node%20%2B%20WebSocket%20%2B%20Vanilla%20JS-37aee2)

## Features

**Core**
- 🔐 **Auth** — register / login with hashed passwords (bcrypt) and JWT sessions
- 💬 **Real-time messaging** over WebSockets (instant delivery, no polling)
- 👥 **Direct messages** and **group chats** (start a chat by username search)
- 🟢 **Presence** + 🕓 **last seen** (with a privacy toggle)
- ✍️ **Typing indicators**
- ⚙️ **Settings / profile editor** — display name, username, bio, avatar color, password
- 🔔 **Desktop notifications** + unread badges
- 📜 **Persistent history** (JSON file store), ⚡ optimistic sending, 🔄 auto-reconnect

**Rich messaging**
- ↩️ **Reply** to a message (with clickable quote + jump-to-message)
- ✏️ **Edit** and 🗑️ **delete** your messages (live for everyone)
- ➡️ **Forward** messages to any chat
- 😀 **Emoji reactions**
- 📋 **Copy** text
- ✓/✓✓ **Read receipts** (sent / read ticks)
- 📌 **Pinned messages** (banner + jump)

**Media & files**
- 📷 **Images** with inline preview
- 📎 **Files** with download cards
- 🎤 **Voice messages** (record in-browser, play inline)

**Organization**
- 🔍 **In-chat message search** (with match navigation)
- 🗂️ **Folders** (All / Personal / Groups / Archived)
- 📌 **Pin** & 🗄️ **archive** chats, 🔕 **mute** notifications per chat (**synced across devices**)
- 🎨 Telegram dark-theme UI, responsive layout

**Groups & scale**
- 👥 **Group management** — rename, add members, leave (live for all members)
- ℹ️ **Chat-info panel** (click the chat header) with member list & contact profile
- 📄 **Paginated history** — loads the latest 50, streams older as you scroll up
- 🛡️ **Brute-force protection** (auth rate limiting), multi-line composer, reconnect sync, upload cleanup

## Quick start

```bash
npm install
npm start
```

Then open **http://localhost:3000**.

To try a conversation, open the app in **two different browsers** (or one normal + one
incognito window), sign up as two different users, click the ✏️ **new chat** button,
pick the other user, and start messaging in real time.

## Deployment

This is a stateful real-time server (WebSockets + disk persistence), so it needs an
always-on host — **not** a serverless platform. See **[DEPLOY.md](DEPLOY.md)** for
full instructions. In short:

- **Render** can host the whole app (frontend + API + WebSocket).
- **Vercel** can host only the **static frontend**, pointing at a backend on Render
  (set `window.TG_API_BASE` in `index.html` and `CORS_ORIGIN` on the backend).

> Dev mode with auto-restart on file changes: `npm run dev`

## How it works

| Layer | Tech | File |
|-------|------|------|
| HTTP API + WebSocket hub | Express + `ws` | [server/index.js](server/index.js) |
| Persistence | Debounced JSON file store | [server/db.js](server/db.js) |
| Auth | JWT + bcrypt | [server/auth.js](server/auth.js) |
| UI | Vanilla JS SPA | [public/app.js](public/app.js) |
| Styling | Telegram dark theme | [public/styles.css](public/styles.css) |

### REST endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/api/register` | Create an account |
| `POST` | `/api/login` | Get a token |
| `GET`  | `/api/me` | Current user |
| `GET`  | `/api/users` | List other users |
| `GET`  | `/api/chats` | My chats (with last message + presence) |
| `POST` | `/api/chats/direct` | Open/create a 1-on-1 chat |
| `POST` | `/api/chats/group` | Create a group |
| `GET`  | `/api/chats/:id/messages` | Message history + read state |
| `PATCH`| `/api/me` | Edit profile / settings |
| `GET`  | `/api/users/search?q=` | Search users by name/username |
| `POST` | `/api/upload` | Upload an image/file/voice (multipart) |

### WebSocket protocol (`/ws?token=…`)

Client → server: `message` (text/attachment/reply/forward), `edit`, `delete`, `react`,
`read`, `pin`, `typing`, `presence-query`
Server → client: `message`, `edit`, `delete`, `react`, `read`, `pin`, `typing`,
`presence`, `presence-list`, `profile-updated`, `chat-created`

## Configuration

| Env var | Default | Notes |
|---------|---------|-------|
| `PORT` | `3000` | HTTP/WS port |
| `JWT_SECRET` | dev secret | **Set this in production** |

## Notes

Data is stored in `data/store.json`; uploads in `data/uploads/`. Delete the `data/`
folder to reset everything. Pin/archive/mute/notification preferences are kept per-browser
in `localStorage`.

This is a learning/demo project — for production you'd swap the JSON store for a real
database, move uploads to object storage, and add rate limiting, auth hardening, and
end-to-end encryption for secret chats.
