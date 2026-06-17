// Tiny JSON-file-backed data store. No native deps, persists across restarts.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
// On hosts like Render, point DATA_DIR at a mounted persistent disk (e.g. /data)
// so accounts, messages and uploads survive restarts and redeploys.
const DATA_DIR = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(__dirname, '..', 'data');
const DATA_FILE = join(DATA_DIR, 'store.json');

// reads: { [chatId]: { [userId]: lastReadCreatedAt } }
const empty = () => ({ users: [], chats: [], messages: [], reads: {} });

function load() {
  if (!existsSync(DATA_FILE)) return empty();
  try {
    return { ...empty(), ...JSON.parse(readFileSync(DATA_FILE, 'utf8')) };
  } catch {
    return empty();
  }
}

const state = load();

let saveTimer = null;
function writeNow() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}
function persist() {
  // Debounced write so a burst of messages doesn't thrash the disk.
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeNow();
  }, 150);
}
// Immediate, durable write for low-frequency critical mutations (accounts, chats)
// so an account can never be lost to a restart inside the debounce window.
function persistSync() {
  writeNow();
}

// Flush any pending debounced write on shutdown so nothing is lost.
process.on('SIGINT', () => { writeNow(); process.exit(0); });
process.on('SIGTERM', () => { writeNow(); process.exit(0); });

export const db = {
  // --- users ---
  users: () => state.users,
  findUser: (id) => state.users.find((u) => u.id === id),
  findUserByName: (username) =>
    state.users.find((u) => u.username.toLowerCase() === username.toLowerCase()),
  addUser(user) {
    state.users.push(user);
    persistSync(); // durable: a new account is written to disk immediately
    return user;
  },
  updateUser(id, patch) {
    const u = state.users.find((x) => x.id === id);
    if (!u) return null;
    Object.assign(u, patch);
    persistSync();
    return u;
  },

  // --- chats ---
  chats: () => state.chats,
  findChat: (id) => state.chats.find((c) => c.id === id),
  chatsForUser: (userId) =>
    state.chats.filter((c) => c.members.includes(userId)),
  findDirectChat: (a, b) =>
    state.chats.find(
      (c) =>
        c.type === 'direct' &&
        c.members.length === 2 &&
        c.members.includes(a) &&
        c.members.includes(b),
    ),
  addChat(chat) {
    state.chats.push(chat);
    persistSync();
    return chat;
  },
  updateChat(id, patch) {
    const c = state.chats.find((x) => x.id === id);
    if (!c) return null;
    Object.assign(c, patch);
    persist();
    return c;
  },
  // Delete a chat for everyone, returning its messages so callers can free files.
  removeChat(id) {
    const i = state.chats.findIndex((c) => c.id === id);
    if (i === -1) return null;
    const [chat] = state.chats.splice(i, 1);
    const removedMessages = state.messages.filter((m) => m.chatId === id);
    state.messages = state.messages.filter((m) => m.chatId !== id);
    delete state.reads[id];
    persistSync();
    return { chat, removedMessages };
  },

  // --- messages ---
  messagesForChat: (chatId) =>
    state.messages
      .filter((m) => m.chatId === chatId)
      .sort((x, y) => x.createdAt - y.createdAt),
  // Page of newest messages older than `before` (or the latest when omitted).
  // Excludes soft-deleted messages and any the viewer deleted just for themselves.
  messagesPage(chatId, before, limit, viewerId) {
    const all = state.messages
      .filter(
        (m) =>
          m.chatId === chatId &&
          !m.deleted &&
          !(viewerId && (m.hiddenFor || []).includes(viewerId)),
      )
      .sort((x, y) => x.createdAt - y.createdAt);
    const filtered = before ? all.filter((m) => m.createdAt < before) : all;
    const page = filtered.slice(-limit);
    return { messages: page, hasMore: filtered.length > page.length };
  },
  findMessage: (id) => state.messages.find((m) => m.id === id),
  // Full-text search across a set of chats (case-insensitive substring).
  searchMessages({ chatIds, q, viewerId, limit = 30 }) {
    const out = [];
    for (const m of state.messages) {
      if (!chatIds.has(m.chatId) || m.deleted || !m.text) continue;
      if (viewerId && (m.hiddenFor || []).includes(viewerId)) continue;
      if (m.text.toLowerCase().includes(q)) out.push(m);
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out.slice(0, limit);
  },
  lastMessage: (chatId, viewerId) => {
    let last = null;
    for (const m of state.messages) {
      if (m.deleted) continue;
      if (viewerId && (m.hiddenFor || []).includes(viewerId)) continue;
      if (m.chatId === chatId && (!last || m.createdAt > last.createdAt)) last = m;
    }
    return last;
  },
  addMessage(message) {
    state.messages.push(message);
    persist();
    return message;
  },
  updateMessage(id, patch) {
    const m = state.messages.find((x) => x.id === id);
    if (!m) return null;
    Object.assign(m, patch);
    persist();
    return m;
  },
  removeMessage(id) {
    const i = state.messages.findIndex((m) => m.id === id);
    if (i === -1) return false;
    state.messages.splice(i, 1);
    persist();
    return true;
  },

  // --- read state ---
  setRead(chatId, userId, ts) {
    if (!state.reads[chatId]) state.reads[chatId] = {};
    const cur = state.reads[chatId][userId] || 0;
    if (ts > cur) {
      state.reads[chatId][userId] = ts;
      persist();
    }
    return state.reads[chatId][userId];
  },
  readsForChat: (chatId) => state.reads[chatId] || {},
};
