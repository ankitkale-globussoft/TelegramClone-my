import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import bcrypt from 'bcryptjs';
import { nanoid } from 'nanoid';
import multer from 'multer';
import webpush from 'web-push';
import { existsSync, mkdirSync, unlink, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, extname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { db } from './db.js';
import { signToken, verifyToken, requireAuth } from './auth.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
// Keep in sync with db.js — persistent storage location (mount a disk here on Render).
const DATA_DIR = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(__dirname, '..', 'data');
const UPLOAD_DIR = join(DATA_DIR, 'uploads');
if (!existsSync(UPLOAD_DIR)) mkdirSync(UPLOAD_DIR, { recursive: true });

// ---- Web Push (VAPID) — keys persisted so subscriptions survive restarts ----
const VAPID_FILE = join(DATA_DIR, 'vapid.json');
let vapid;
if (existsSync(VAPID_FILE)) {
  vapid = JSON.parse(readFileSync(VAPID_FILE, 'utf8'));
} else {
  vapid = webpush.generateVAPIDKeys();
  writeFileSync(VAPID_FILE, JSON.stringify(vapid, null, 2));
}
webpush.setVapidDetails(
  process.env.VAPID_SUBJECT || 'mailto:admin@telegram-clone.local',
  vapid.publicKey,
  vapid.privateKey,
);

const app = express();

// CORS — only needed when the frontend is hosted on a different origin
// (e.g. a static frontend on Vercel calling this backend on Render).
// Set CORS_ORIGIN to that frontend URL (comma-separated for several), or "*".
const CORS_ORIGINS = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
if (CORS_ORIGINS.length) {
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (CORS_ORIGINS.includes('*')) res.setHeader('Access-Control-Allow-Origin', '*');
    else if (origin && CORS_ORIGINS.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}

app.use(express.json());
app.use(express.static(join(__dirname, '..', 'public')));
app.use('/uploads', express.static(UPLOAD_DIR));

// ---- file uploads (images, files, voice notes) ----
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, nanoid() + extname(file.originalname || '')),
  }),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB
});

const AVATAR_COLORS = [
  '#e17076', '#7bc862', '#65aadd', '#a695e7',
  '#ee7aae', '#6ec9cb', '#faa774', '#5caaef',
];

// ---- shape helpers (never leak password hashes to clients) -----------------
const publicUser = (u) =>
  u && {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    avatarColor: u.avatarColor,
    bio: u.bio || '',
    showLastSeen: u.showLastSeen !== false, // default on
  };

// The richer view of *yourself* — includes private synced preferences.
const defaultPrefs = () => ({ pinned: [], archived: [], muted: [], notifications: false });
const selfUser = (u) =>
  u && { ...publicUser(u), prefs: { ...defaultPrefs(), ...(u.prefs || {}) } };

// Last seen a viewer is allowed to see (null when the user hides it or is unknown).
const visibleLastSeen = (u) =>
  u && u.showLastSeen !== false ? u.lastSeen || null : null;

function chatView(chat, userId) {
  const last = db.lastMessage(chat.id, userId);
  let title = chat.name;
  let avatarColor = '#65aadd';
  let peerId = null;
  if (chat.type === 'direct') {
    const otherId = chat.members.find((m) => m !== userId);
    const other = db.findUser(otherId);
    title = other ? other.displayName : 'Unknown';
    avatarColor = other ? other.avatarColor : avatarColor;
    peerId = otherId;
  }
  return {
    id: chat.id,
    type: chat.type,
    title,
    avatarColor,
    peerId,
    members: chat.members,
    pinnedMessageId: chat.pinnedMessageId || null,
    lastMessage: last ? lastPreview(last) : null,
    updatedAt: last ? last.createdAt : chat.createdAt,
  };
}

// Short preview text for the chat list (handles attachments + deletions).
function lastPreview(m) {
  let text = m.text || '';
  if (m.deleted) text = 'Message deleted';
  else if (m.attachment) {
    const a = m.attachment;
    text = a.type === 'image' ? '📷 Photo' : a.type === 'voice' ? '🎤 Voice message' : `📎 ${a.name || 'File'}`;
  }
  return { text, senderId: m.senderId, createdAt: m.createdAt };
}

// Only accept attachments that point at a file we actually stored.
function sanitizeAttachment(a) {
  if (!a || typeof a !== 'object') return null;
  if (typeof a.url !== 'string' || !a.url.startsWith('/uploads/')) return null;
  const types = ['image', 'file', 'voice'];
  return {
    type: types.includes(a.type) ? a.type : 'file',
    url: a.url,
    name: (a.name || 'file').toString().slice(0, 120),
    size: Number(a.size) || 0,
    mime: (a.mime || '').toString().slice(0, 80),
    duration: a.duration ? Number(a.duration) : null,
  };
}

// Fill in defaults so older/partial messages always carry the rich fields.
function normalizeMessage(m) {
  return {
    id: m.id,
    chatId: m.chatId,
    senderId: m.senderId,
    text: m.text || '',
    createdAt: m.createdAt,
    replyTo: m.replyTo || null,
    editedAt: m.editedAt || null,
    deleted: !!m.deleted,
    forwardedFrom: m.forwardedFrom || null,
    reactions: m.reactions || {},
    attachment: m.attachment || null,
  };
}

// ---- simple in-memory rate limiter (brute-force / spam protection) ---------
function rateLimit({ windowMs, max }) {
  const hits = new Map(); // ip -> [timestamps]
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max)
      return res.status(429).json({ error: 'Too many attempts. Please wait a moment.' });
    recent.push(now);
    hits.set(ip, recent);
    next();
  };
}
const authLimiter = rateLimit({ windowMs: 60_000, max: 20 }); // 20/min per IP

// ============================ AUTH ==========================================
app.post('/api/register', authLimiter, async (req, res) => {
  const { username, displayName, password } = req.body || {};
  if (!username || !password)
    return res.status(400).json({ error: 'Username and password are required' });
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username))
    return res.status(400).json({ error: 'Username must be 3-20 letters, numbers or _' });
  if (password.length < 4)
    return res.status(400).json({ error: 'Password must be at least 4 characters' });
  if (db.findUserByName(username))
    return res.status(409).json({ error: 'Username is taken' });

  const user = db.addUser({
    id: nanoid(),
    username,
    displayName: (displayName || username).trim().slice(0, 40),
    passwordHash: await bcrypt.hash(password, 10),
    avatarColor: AVATAR_COLORS[db.users().length % AVATAR_COLORS.length],
    bio: '',
    showLastSeen: true,
    lastSeen: Date.now(),
    createdAt: Date.now(),
  });
  res.json({ token: signToken(user.id), user: selfUser(user) });
});

app.post('/api/login', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  const user = db.findUserByName(username || '');
  if (!user || !(await bcrypt.compare(password || '', user.passwordHash)))
    return res.status(401).json({ error: 'Invalid username or password' });
  res.json({ token: signToken(user.id), user: selfUser(user) });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: selfUser(db.findUser(req.userId)) });
});

// Sync per-account preferences (pin/archive/mute chats + notifications).
app.put('/api/me/prefs', requireAuth, (req, res) => {
  const cur = { ...defaultPrefs(), ...(db.findUser(req.userId).prefs || {}) };
  const body = req.body || {};
  const arr = (v, fb) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 500) : fb);
  const prefs = {
    pinned: arr(body.pinned, cur.pinned),
    archived: arr(body.archived, cur.archived),
    muted: arr(body.muted, cur.muted),
    notifications: body.notifications != null ? !!body.notifications : cur.notifications,
  };
  db.updateUser(req.userId, { prefs });
  res.json({ prefs });
});

// ---- Web Push subscription management ----
app.get('/api/push/key', (req, res) => res.json({ key: vapid.publicKey }));

app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const sub = req.body?.subscription;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: 'Invalid subscription' });
  const user = db.findUser(req.userId);
  const subs = (user.pushSubscriptions || []).filter((s) => s.endpoint !== sub.endpoint);
  subs.push(sub);
  db.updateUser(req.userId, { pushSubscriptions: subs.slice(-5) }); // cap per user
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', requireAuth, (req, res) => {
  const endpoint = req.body?.endpoint;
  const user = db.findUser(req.userId);
  const subs = (user.pushSubscriptions || []).filter((s) => s.endpoint !== endpoint);
  db.updateUser(req.userId, { pushSubscriptions: subs });
  res.json({ ok: true });
});

// Edit your own profile / settings.
app.patch('/api/me', requireAuth, async (req, res) => {
  const user = db.findUser(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const { displayName, username, bio, avatarColor, showLastSeen, currentPassword, newPassword } =
    req.body || {};
  const patch = {};

  if (displayName != null) {
    const dn = displayName.trim();
    if (!dn) return res.status(400).json({ error: 'Display name cannot be empty' });
    patch.displayName = dn.slice(0, 40);
  }
  if (username != null && username !== user.username) {
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username))
      return res.status(400).json({ error: 'Username must be 3-20 letters, numbers or _' });
    const taken = db.findUserByName(username);
    if (taken && taken.id !== user.id)
      return res.status(409).json({ error: 'Username is taken' });
    patch.username = username;
  }
  if (bio != null) patch.bio = bio.toString().slice(0, 120);
  if (avatarColor != null && /^#[0-9a-fA-F]{6}$/.test(avatarColor)) patch.avatarColor = avatarColor;
  if (showLastSeen != null) patch.showLastSeen = !!showLastSeen;

  if (newPassword) {
    if (!(await bcrypt.compare(currentPassword || '', user.passwordHash)))
      return res.status(403).json({ error: 'Current password is incorrect' });
    if (newPassword.length < 4)
      return res.status(400).json({ error: 'New password must be at least 4 characters' });
    patch.passwordHash = await bcrypt.hash(newPassword, 10);
  }

  const updated = db.updateUser(req.userId, patch);
  // Let contacts know the profile changed (name/color/bio refresh live).
  for (const chat of db.chatsForUser(req.userId)) {
    broadcastToChat(chat, { type: 'profile-updated', user: publicUser(updated) }, req.userId);
  }
  res.json({ user: selfUser(updated) });
});

// ============================ USERS =========================================
app.get('/api/users', requireAuth, (req, res) => {
  res.json({ users: db.users().filter((u) => u.id !== req.userId).map(publicUser) });
});

// Search users by username or display name (substring, case-insensitive).
app.get('/api/users/search', requireAuth, (req, res) => {
  const q = (req.query.q || '').toString().trim().toLowerCase();
  const matches = db
    .users()
    .filter((u) => u.id !== req.userId)
    .filter(
      (u) =>
        !q ||
        u.username.toLowerCase().includes(q) ||
        u.displayName.toLowerCase().includes(q),
    )
    .slice(0, 50)
    .map(publicUser);
  res.json({ users: matches });
});

// Look up a single user by exact username (to start a chat by handle).
app.get('/api/users/by-username/:username', requireAuth, (req, res) => {
  const user = db.findUserByName(req.params.username);
  if (!user || user.id === req.userId)
    return res.status(404).json({ error: 'User not found' });
  res.json({ user: publicUser(user) });
});

// Global message search across all chats the user belongs to.
app.get('/api/search', requireAuth, (req, res) => {
  const q = (req.query.q || '').toString().trim().toLowerCase();
  if (q.length < 2) return res.json({ results: [] });
  const myChats = db.chatsForUser(req.userId);
  const chatIds = new Set(myChats.map((c) => c.id));
  const titleById = new Map(myChats.map((c) => [c.id, chatView(c, req.userId).title]));
  const matches = db.searchMessages({ chatIds, q, viewerId: req.userId, limit: 30 });
  res.json({
    results: matches.map((m) => ({
      chatId: m.chatId,
      chatTitle: titleById.get(m.chatId) || 'Chat',
      messageId: m.id,
      text: m.text,
      senderId: m.senderId,
      createdAt: m.createdAt,
    })),
  });
});

// ============================ CHATS =========================================
app.get('/api/chats', requireAuth, (req, res) => {
  const chats = db
    .chatsForUser(req.userId)
    .map((c) => chatView(c, req.userId))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  res.json({ chats });
});

// Open (or lazily create) a 1-on-1 chat with another user.
app.post('/api/chats/direct', requireAuth, (req, res) => {
  const { userId } = req.body || {};
  if (!userId || userId === req.userId)
    return res.status(400).json({ error: 'Invalid user' });
  if (!db.findUser(userId)) return res.status(404).json({ error: 'User not found' });

  let chat = db.findDirectChat(req.userId, userId);
  if (!chat) {
    chat = db.addChat({
      id: nanoid(),
      type: 'direct',
      name: null,
      members: [req.userId, userId],
      createdBy: req.userId,
      createdAt: Date.now(),
    });
  }
  res.json({ chat: chatView(chat, req.userId) });
});

app.post('/api/chats/group', requireAuth, (req, res) => {
  const { name, memberIds } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Group name is required' });
  const members = Array.from(new Set([req.userId, ...(memberIds || [])])).filter((id) =>
    db.findUser(id),
  );
  if (members.length < 2)
    return res.status(400).json({ error: 'Pick at least one other member' });

  const chat = db.addChat({
    id: nanoid(),
    type: 'group',
    name: name.trim().slice(0, 60),
    members,
    createdBy: req.userId,
    createdAt: Date.now(),
  });
  // Tell every member (who is online) about the new group.
  for (const m of members) pushToUser(m, { type: 'chat-created', chat: chatView(chat, m) });
  res.json({ chat: chatView(chat, req.userId) });
});

app.get('/api/chats/:id/messages', requireAuth, (req, res) => {
  const chat = db.findChat(req.params.id);
  if (!chat || !chat.members.includes(req.userId))
    return res.status(404).json({ error: 'Chat not found' });
  const before = req.query.before ? Number(req.query.before) : null;
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const page = db.messagesPage(chat.id, before, limit, req.userId);
  res.json({
    messages: page.messages.map(normalizeMessage),
    hasMore: page.hasMore,
    reads: db.readsForChat(chat.id), // { userId: lastReadCreatedAt }
  });
});

// ============================ GROUP MANAGEMENT ==============================
// Members of a chat (for the chat-info panel).
app.get('/api/chats/:id/members', requireAuth, (req, res) => {
  const chat = db.findChat(req.params.id);
  if (!chat || !chat.members.includes(req.userId))
    return res.status(404).json({ error: 'Chat not found' });
  res.json({
    members: chat.members.map((id) => publicUser(db.findUser(id))).filter(Boolean),
    createdBy: chat.createdBy,
  });
});

// Rename a group.
app.patch('/api/chats/:id', requireAuth, (req, res) => {
  const chat = db.findChat(req.params.id);
  if (!chat || !chat.members.includes(req.userId))
    return res.status(404).json({ error: 'Chat not found' });
  if (chat.type !== 'group') return res.status(400).json({ error: 'Only groups can be renamed' });
  const name = (req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Group name is required' });
  db.updateChat(chat.id, { name: name.slice(0, 60) });
  broadcastChatUpdate(chat);
  res.json({ chat: chatView(chat, req.userId) });
});

// Add members to a group.
app.post('/api/chats/:id/members', requireAuth, (req, res) => {
  const chat = db.findChat(req.params.id);
  if (!chat || !chat.members.includes(req.userId))
    return res.status(404).json({ error: 'Chat not found' });
  if (chat.type !== 'group') return res.status(400).json({ error: 'Not a group' });
  const incoming = (req.body?.memberIds || []).filter((id) => db.findUser(id) && !chat.members.includes(id));
  if (!incoming.length) return res.status(400).json({ error: 'No valid new members' });
  const members = [...chat.members, ...incoming];
  db.updateChat(chat.id, { members });
  // Newcomers get the chat; everyone gets the updated member list.
  for (const m of incoming) pushToUser(m, { type: 'chat-created', chat: chatView(chat, m) });
  broadcastChatUpdate(chat);
  res.json({ chat: chatView(chat, req.userId) });
});

// Leave a group.
app.post('/api/chats/:id/leave', requireAuth, (req, res) => {
  const chat = db.findChat(req.params.id);
  if (!chat || !chat.members.includes(req.userId))
    return res.status(404).json({ error: 'Chat not found' });
  if (chat.type !== 'group') return res.status(400).json({ error: 'You can only leave groups' });
  const members = chat.members.filter((id) => id !== req.userId);
  db.updateChat(chat.id, { members });
  pushToUser(req.userId, { type: 'chat-removed', chatId: chat.id });
  broadcastChatUpdate(chat);
  res.json({ ok: true });
});

// Delete a chat for EVERYONE — removes the conversation, its messages and files.
app.delete('/api/chats/:id', requireAuth, (req, res) => {
  const chat = db.findChat(req.params.id);
  if (!chat || !chat.members.includes(req.userId))
    return res.status(404).json({ error: 'Chat not found' });
  const members = [...chat.members];
  const result = db.removeChat(chat.id);
  // Free any attachment files belonging to the deleted messages.
  for (const m of result.removedMessages) {
    if (m.attachment && typeof m.attachment.url === 'string' && m.attachment.url.startsWith('/uploads/')) {
      unlink(join(UPLOAD_DIR, basename(m.attachment.url)), () => {});
    }
  }
  // Tell every member (both sides) the chat is gone.
  for (const memberId of members) pushToUser(memberId, { type: 'chat-removed', chatId: chat.id });
  res.json({ ok: true });
});

// ============================ FILE UPLOAD ===================================
app.post('/api/upload', requireAuth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const mime = req.file.mimetype || '';
  const kind = req.body.kind || ''; // client hint ('voice')
  let type = 'file';
  if (kind === 'voice' || mime.startsWith('audio/')) type = 'voice';
  else if (mime.startsWith('image/')) type = 'image';
  res.json({
    attachment: {
      type,
      url: `/uploads/${req.file.filename}`,
      name: req.file.originalname || req.file.filename,
      size: req.file.size,
      mime,
      duration: req.body.duration ? Number(req.body.duration) : null,
    },
  });
});

// ============================ WEBSOCKET HUB =================================
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// userId -> Set<WebSocket>
const connections = new Map();

function pushToUser(userId, payload) {
  const sockets = connections.get(userId);
  if (!sockets) return;
  const data = JSON.stringify(payload);
  for (const ws of sockets) if (ws.readyState === ws.OPEN) ws.send(data);
}

function broadcastToChat(chat, payload, exceptUserId = null) {
  for (const memberId of chat.members) {
    if (memberId !== exceptUserId) pushToUser(memberId, payload);
  }
}

// Push an updated chat view (title/members changed) to every current member.
function broadcastChatUpdate(chat) {
  for (const memberId of chat.members) {
    pushToUser(memberId, { type: 'chat-updated', chat: chatView(chat, memberId) });
  }
}

function isOnline(userId) {
  return connections.has(userId) && connections.get(userId).size > 0;
}

// Send a Web Push to all of a user's registered devices; prune dead ones.
async function sendPush(userId, payload) {
  const user = db.findUser(userId);
  if (!user || !user.pushSubscriptions?.length) return;
  const data = JSON.stringify(payload);
  for (const sub of [...user.pushSubscriptions]) {
    try {
      await webpush.sendNotification(sub, data);
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        const subs = (db.findUser(userId).pushSubscriptions || []).filter((s) => s.endpoint !== sub.endpoint);
        db.updateUser(userId, { pushSubscriptions: subs });
      }
    }
  }
}

// On a new message, push to members who are OFFLINE (online users get in-app/WS
// notifications), respecting their mute list and notification preference.
function pushNewMessage(chat, message) {
  const sender = db.findUser(message.senderId);
  const senderName = sender ? sender.displayName : 'Someone';
  let body = message.text || '';
  if (message.attachment) {
    const a = message.attachment;
    body = a.type === 'image' ? '📷 Photo' : a.type === 'voice' ? '🎤 Voice message' : `📎 ${a.name || 'File'}`;
  }
  const isGroup = chat.type === 'group';
  const title = isGroup ? chat.name : senderName;
  if (isGroup) body = `${senderName}: ${body}`;

  for (const memberId of chat.members) {
    if (memberId === message.senderId || isOnline(memberId)) continue;
    const u = db.findUser(memberId);
    if (!u || u.prefs?.notifications === false) continue;
    if (u.prefs?.muted?.includes(chat.id)) continue;
    sendPush(memberId, { title, body, chatId: chat.id });
  }
}

// Notify a user's contacts that their presence changed.
function broadcastPresence(userId, online) {
  const lastSeen = online ? null : visibleLastSeen(db.findUser(userId));
  for (const chat of db.chatsForUser(userId)) {
    broadcastToChat(chat, { type: 'presence', userId, online, lastSeen }, userId);
  }
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const userId = verifyToken(url.searchParams.get('token') || '');
  if (!userId || !db.findUser(userId)) {
    ws.close(4001, 'Unauthorized');
    return;
  }

  if (!connections.has(userId)) connections.set(userId, new Set());
  connections.get(userId).add(ws);
  const wasOffline = connections.get(userId).size === 1;
  if (wasOffline) broadcastPresence(userId, true);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'message') {
      const chat = db.findChat(msg.chatId);
      const text = (msg.text || '').toString().trim();
      const attachment = sanitizeAttachment(msg.attachment);
      if (!chat || !chat.members.includes(userId) || (!text && !attachment)) return;

      // Validate replyTo / forward references belong to a real message.
      let replyTo = null;
      if (msg.replyTo) {
        const r = db.findMessage(msg.replyTo);
        if (r && r.chatId === chat.id) replyTo = r.id;
      }
      let forwardedFrom = null;
      if (msg.forwardedFrom && typeof msg.forwardedFrom.name === 'string') {
        forwardedFrom = { name: msg.forwardedFrom.name.slice(0, 60) };
      }

      const message = normalizeMessage(
        db.addMessage({
          id: nanoid(),
          chatId: chat.id,
          senderId: userId,
          text: text.slice(0, 4000),
          createdAt: Date.now(),
          replyTo,
          forwardedFrom,
          attachment,
          reactions: {},
        }),
      );
      // Sender just read their own message.
      db.setRead(chat.id, userId, message.createdAt);
      pushToUser(userId, { type: 'message', message, tempId: msg.tempId });
      broadcastToChat(chat, { type: 'message', message }, userId);
      pushNewMessage(chat, message); // Web Push to offline members
    } else if (msg.type === 'edit') {
      const m = db.findMessage(msg.messageId);
      const text = (msg.text || '').toString().trim();
      if (!m || m.senderId !== userId || m.deleted || !text) return;
      const updated = normalizeMessage(db.updateMessage(m.id, { text: text.slice(0, 4000), editedAt: Date.now() }));
      const chat = db.findChat(m.chatId);
      if (chat) broadcastToChat(chat, { type: 'edit', message: updated });
    } else if (msg.type === 'delete') {
      const m = db.findMessage(msg.messageId);
      if (!m) return;
      const chat = db.findChat(m.chatId);
      if (!chat || !chat.members.includes(userId)) return;
      const scope = msg.scope === 'everyone' ? 'everyone' : 'me';

      if (scope === 'everyone') {
        if (m.senderId !== userId) return; // only the author can delete for everyone
        // Free the stored file so deleted attachments don't leak disk space.
        if (m.attachment && typeof m.attachment.url === 'string' && m.attachment.url.startsWith('/uploads/')) {
          unlink(join(UPLOAD_DIR, basename(m.attachment.url)), () => {});
        }
        db.removeMessage(m.id);
        if (chat.pinnedMessageId === m.id) {
          db.updateChat(chat.id, { pinnedMessageId: null });
          broadcastToChat(chat, { type: 'pin', chatId: chat.id, pinnedMessageId: null });
        }
        broadcastToChat(chat, { type: 'delete', messageId: m.id, chatId: chat.id });
      } else {
        // Delete just for me: hide it for this user only (persists across reloads).
        const hiddenFor = Array.from(new Set([...(m.hiddenFor || []), userId]));
        db.updateMessage(m.id, { hiddenFor });
        pushToUser(userId, { type: 'delete', messageId: m.id, chatId: chat.id });
      }
    } else if (msg.type === 'react') {
      const m = db.findMessage(msg.messageId);
      const emoji = (msg.emoji || '').toString().slice(0, 8);
      if (!m || m.deleted || !emoji) return;
      const chat = db.findChat(m.chatId);
      if (!chat || !chat.members.includes(userId)) return;
      const reactions = { ...(m.reactions || {}) };
      // Toggle: one reaction per user per emoji; remove others by same user (single reaction).
      for (const key of Object.keys(reactions)) {
        reactions[key] = reactions[key].filter((u) => u !== userId);
        if (reactions[key].length === 0) delete reactions[key];
      }
      const had = (m.reactions?.[emoji] || []).includes(userId);
      if (!had) reactions[emoji] = [...(reactions[emoji] || []), userId];
      const updated = normalizeMessage(db.updateMessage(m.id, { reactions }));
      broadcastToChat(chat, { type: 'react', message: updated });
    } else if (msg.type === 'read') {
      const chat = db.findChat(msg.chatId);
      if (!chat || !chat.members.includes(userId)) return;
      const last = db.lastMessage(chat.id);
      const ts = last ? last.createdAt : Date.now();
      db.setRead(chat.id, userId, ts);
      // Tell other members so senders can flip ticks to "read".
      broadcastToChat(chat, { type: 'read', chatId: chat.id, userId, lastReadAt: ts }, userId);
    } else if (msg.type === 'pin') {
      const chat = db.findChat(msg.chatId);
      if (!chat || !chat.members.includes(userId)) return;
      let pinnedMessageId = null;
      if (msg.messageId) {
        const m = db.findMessage(msg.messageId);
        if (m && m.chatId === chat.id) pinnedMessageId = m.id;
      }
      db.updateChat(chat.id, { pinnedMessageId });
      broadcastToChat(chat, { type: 'pin', chatId: chat.id, pinnedMessageId });
    } else if (msg.type === 'typing') {
      const chat = db.findChat(msg.chatId);
      if (!chat || !chat.members.includes(userId)) return;
      broadcastToChat(
        chat,
        { type: 'typing', chatId: chat.id, userId },
        userId,
      );
    } else if (msg.type === 'presence-query') {
      // Client asks which of the given users are online + their last-seen times.
      const ids = Array.isArray(msg.userIds) ? msg.userIds : [];
      const lastSeen = {};
      for (const id of ids) {
        if (!isOnline(id)) {
          const ts = visibleLastSeen(db.findUser(id));
          if (ts) lastSeen[id] = ts;
        }
      }
      ws.send(
        JSON.stringify({
          type: 'presence-list',
          online: ids.filter(isOnline),
          lastSeen,
        }),
      );
    }
  });

  ws.on('close', () => {
    const set = connections.get(userId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) {
      connections.delete(userId);
      // Record when they went offline, then tell contacts.
      db.updateUser(userId, { lastSeen: Date.now() });
      broadcastPresence(userId, false);
    }
  });
});

server.listen(PORT, () => {
  console.log(`\n  🚀 Telegram clone running at http://localhost:${PORT}\n`);
});
