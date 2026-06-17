'use strict';

// ============================ STATE ============================
const state = {
  token: localStorage.getItem('tg_token') || null,
  me: null,
  chats: [],            // chatView objects
  users: [],            // other users
  activeChatId: null,
  messagesByChat: {},   // chatId -> [messages]
  online: new Set(),    // userIds known to be online
  ws: null,
  typingTimers: {},     // chatId -> timeout (incoming display)
  myTypingThrottle: 0,
  groupSelection: new Set(),
  lastSeen: {},         // userId -> timestamp (when last online)
  unread: {},           // chatId -> unread count
  notifications: false,
  windowFocused: true,
  readsByChat: {},      // chatId -> { userId: lastReadAt }
  replyingTo: null,     // message object being replied to
  editingId: null,      // message id being edited
  folder: 'all',
  pinnedChats: new Set(),   // synced from server prefs
  archivedChats: new Set(),
  mutedChats: new Set(),
  pagination: {},       // chatId -> { hasMore, loading }
  chatSearch: { active: false, term: '', matches: [], index: 0 },
  recorder: null,
  everConnected: false,
};

// Load synced preferences (from /api/me) into local Sets.
function applyPrefs(prefs = {}) {
  state.pinnedChats = new Set(prefs.pinned || []);
  state.archivedChats = new Set(prefs.archived || []);
  state.mutedChats = new Set(prefs.muted || []);
  state.notifications = !!prefs.notifications;
}

// Persist preferences to the server so they follow you across devices.
let savePrefsTimer = null;
function savePrefs() {
  clearTimeout(savePrefsTimer);
  savePrefsTimer = setTimeout(() => {
    api('/api/me/prefs', {
      method: 'PUT',
      body: JSON.stringify({
        pinned: [...state.pinnedChats],
        archived: [...state.archivedChats],
        muted: [...state.mutedChats],
        notifications: state.notifications,
      }),
    }).catch(() => {});
  }, 250);
}

const REACTION_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🔥', '🎉', '👏'];

const AVATAR_COLORS = [
  '#e17076', '#7bc862', '#65aadd', '#a695e7',
  '#ee7aae', '#6ec9cb', '#faa774', '#5caaef',
];

// ============================ DOM HELPERS ============================
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const initials = (name) =>
  (name || '?')
    .split(' ')
    .map((w) => w[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

function paintAvatar(node, name, color) {
  node.textContent = initials(name);
  node.style.background = color || 'var(--accent-grad)';
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function fmtDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'long', day: 'numeric' });
}
function fmtLastSeen(ts) {
  if (!ts) return 'last seen recently';
  const secs = Math.floor((Date.now() - ts) / 1000);
  if (secs < 60) return 'last seen just now';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `last seen ${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `last seen ${hrs} hour${hrs > 1 ? 's' : ''} ago`;
  const d = new Date(ts);
  const today = new Date();
  if (Math.floor((today - d) / 86400000) < 2) return `last seen yesterday at ${fmtTime(ts)}`;
  return `last seen ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
}

// ============================ API ============================
// Backend base — empty for same-origin hosting; set window.TG_API_BASE in
// index.html when the frontend is hosted separately (e.g. Vercel → Render).
const API_BASE = (window.TG_API_BASE || '').replace(/\/$/, '');
// Absolute URL for server resources like uploaded images/files.
const mediaUrl = (path) => (path && path.startsWith('/') ? API_BASE + path : path);

async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(API_BASE + path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// ============================ AUTH UI ============================
let authMode = 'login';

function renderAuthMode() {
  const isLogin = authMode === 'login';
  $('auth-title').textContent = isLogin ? 'Sign in to Telegram' : 'Create your account';
  $('auth-subtitle').textContent = isLogin
    ? 'Please enter your username and password.'
    : 'Pick a username, a display name and a password.';
  $('auth-submit').textContent = isLogin ? 'Sign In' : 'Sign Up';
  $('auth-switch-text').textContent = isLogin ? "Don't have an account?" : 'Already have an account?';
  $('auth-switch-link').textContent = isLogin ? 'Sign Up' : 'Sign In';
  $('f-displayname').classList.toggle('hidden', isLogin);
  $('auth-error').textContent = '';
}

$('auth-switch-link').addEventListener('click', (e) => {
  e.preventDefault();
  authMode = authMode === 'login' ? 'register' : 'login';
  renderAuthMode();
});

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('f-username').value.trim();
  const password = $('f-password').value;
  const displayName = $('f-displayname').value.trim();
  $('auth-error').textContent = '';
  try {
    const body = authMode === 'login' ? { username, password } : { username, password, displayName };
    const data = await api(`/api/${authMode}`, { method: 'POST', body: JSON.stringify(body) });
    state.token = data.token;
    state.me = data.user;
    localStorage.setItem('tg_token', data.token);
    await enterApp();
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
});

// Show/hide password toggle.
$('toggle-password').addEventListener('click', () => {
  const input = $('f-password');
  const btn = $('toggle-password');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.classList.toggle('active', show);
  btn.title = show ? 'Hide password' : 'Show password';
  btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  btn.querySelector('.eye-show').classList.toggle('hidden', show);
  btn.querySelector('.eye-hide').classList.toggle('hidden', !show);
  input.focus();
});

// ============================ APP BOOTSTRAP ============================
async function enterApp() {
  $('auth-screen').classList.add('hidden');
  $('app').classList.remove('hidden');

  renderMe();
  applyPrefs(state.me.prefs);

  await loadChats();
  await loadUsers();
  connectWs();
  initPush();
}

function renderMe() {
  paintAvatar($('me-avatar'), state.me.displayName, state.me.avatarColor);
  $('me-name').textContent = state.me.displayName;
  $('me-username').textContent = '@' + state.me.username;
}

async function loadChats() {
  const { chats } = await api('/api/chats');
  state.chats = chats;
  renderChatList();
}

async function loadUsers() {
  const { users } = await api('/api/users');
  state.users = users;
}

function logout() {
  localStorage.removeItem('tg_token');
  if (state.ws) state.ws.close();
  location.reload();
}
$('logout-btn').addEventListener('click', logout);

// ============================ WEBSOCKET ============================
function wsUrl() {
  // Derive the ws:// URL from the backend base (or current origin if same-origin).
  const base = API_BASE || location.origin;
  const u = new URL(base);
  const proto = u.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${u.host}/ws?token=${state.token}`;
}
function connectWs() {
  const ws = new WebSocket(wsUrl());
  state.ws = ws;

  ws.addEventListener('open', async () => {
    // Ask which of my contacts are online.
    const ids = [...new Set(state.chats.flatMap((c) => c.members))].filter((id) => id !== state.me.id);
    ws.send(JSON.stringify({ type: 'presence-query', userIds: ids }));

    // On a RECONNECT (not the first connect), pull anything we missed while
    // the socket was down, so the UI doesn't silently fall out of sync.
    if (state.everConnected) {
      try {
        await loadChats();
        if (state.activeChatId) {
          const { messages, reads, hasMore } = await api(`/api/chats/${state.activeChatId}/messages?limit=50`);
          state.messagesByChat[state.activeChatId] = messages;
          state.readsByChat[state.activeChatId] = reads || {};
          state.pagination[state.activeChatId] = { hasMore: !!hasMore, loading: false };
          renderMessages();
          updatePinnedBanner();
          markChatRead(state.activeChatId);
        }
      } catch { /* will retry on next reconnect */ }
    }
    state.everConnected = true;
  });

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'message') onIncomingMessage(msg);
    else if (msg.type === 'edit' || msg.type === 'react') onMessageMutated(msg.message);
    else if (msg.type === 'delete') onMessageDeleted(msg);
    else if (msg.type === 'read') onRead(msg);
    else if (msg.type === 'pin') onPin(msg);
    else if (msg.type === 'typing') onTyping(msg);
    else if (msg.type === 'presence') onPresence(msg.userId, msg.online, msg.lastSeen);
    else if (msg.type === 'presence-list') {
      msg.online.forEach((id) => state.online.add(id));
      Object.assign(state.lastSeen, msg.lastSeen || {});
      renderChatList();
      refreshHeaderStatus();
    } else if (msg.type === 'profile-updated') {
      onProfileUpdated(msg.user);
    } else if (msg.type === 'chat-created') {
      if (!state.chats.find((c) => c.id === msg.chat.id)) {
        state.chats.unshift(msg.chat);
        renderChatList();
      }
    } else if (msg.type === 'chat-updated') {
      onChatUpdated(msg.chat);
    } else if (msg.type === 'chat-removed') {
      onChatRemoved(msg.chatId);
    }
  });

  ws.addEventListener('close', (ev) => {
    if (ev.code === 4001) return logout();
    // Auto-reconnect after a short delay.
    setTimeout(() => { if (state.token) connectWs(); }, 2000);
  });
}

function wsSend(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(obj));
}

// ---- incoming events ----
function onIncomingMessage({ message, tempId }) {
  const list = state.messagesByChat[message.chatId];
  if (list) {
    if (tempId) {
      const idx = list.findIndex((m) => m.tempId === tempId);
      if (idx !== -1) list[idx] = message;
      else list.push(message);
    } else if (!list.find((m) => m.id === message.id)) {
      list.push(message);
    }
  }

  // Update chat list preview + ordering.
  const chat = state.chats.find((c) => c.id === message.chatId);
  if (chat) {
    chat.lastMessage = previewOf(message);
    chat.updatedAt = message.createdAt;
    state.chats.sort((a, b) => b.updatedAt - a.updatedAt);
    renderChatList($('search-input').value);
  } else {
    // A chat we didn't know about yet (someone messaged us first).
    loadChats();
  }

  const fromMe = message.senderId === state.me.id;
  const isActiveAndFocused =
    message.chatId === state.activeChatId && state.windowFocused;

  // If a message comes from someone we don't recognise (e.g. a member who
  // joined after we loaded), fetch their profile then re-render with their name.
  if (!fromMe && chat && !state.users.find((u) => u.id === message.senderId)) {
    ensureMembersKnown(chat).then(() => {
      if (message.chatId === state.activeChatId) renderMessages();
      renderChatList($('search-input').value);
    });
  }

  if (message.chatId === state.activeChatId) {
    clearTypingFor(message.chatId);
    renderMessages();
    scrollMessagesToBottom();
    if (!fromMe && state.windowFocused) markChatRead(message.chatId);
  }

  // Unread + notification for messages from others not currently being read.
  if (!fromMe && !isActiveAndFocused) {
    state.unread[message.chatId] = (state.unread[message.chatId] || 0) + 1;
    renderChatList($('search-input').value);
    if (!state.mutedChats.has(message.chatId)) notify(message);
  }
}

// Chat-list preview text for any message (attachment/deleted aware).
function previewOf(m) {
  let text = m.text || '';
  if (m.deleted) text = 'Message deleted';
  else if (m.attachment) {
    const a = m.attachment;
    text = a.type === 'image' ? '📷 Photo' : a.type === 'voice' ? '🎤 Voice message' : `📎 ${a.name || 'File'}`;
  }
  return { text, senderId: m.senderId, createdAt: m.createdAt };
}

// An edit/react arrived — replace the message in place and re-render.
function onMessageMutated(message) {
  const list = state.messagesByChat[message.chatId];
  if (list) {
    const idx = list.findIndex((m) => m.id === message.id);
    if (idx !== -1) list[idx] = message;
  }
  const chat = state.chats.find((c) => c.id === message.chatId);
  if (chat && chat.lastMessage && chat.lastMessage.createdAt === message.createdAt) {
    chat.lastMessage = previewOf(message);
    renderChatList($('search-input').value);
  }
  if (message.chatId === state.activeChatId) {
    renderMessages();
    updatePinnedBanner();
  }
}

// A message was deleted — remove the bubble entirely (no placeholder).
function onMessageDeleted({ messageId, chatId }) {
  const list = state.messagesByChat[chatId];
  if (list) {
    const idx = list.findIndex((m) => m.id === messageId);
    if (idx !== -1) list.splice(idx, 1);
  }
  // Refresh the chat-list preview to the new most-recent message.
  const chat = state.chats.find((c) => c.id === chatId);
  if (chat) {
    const remaining = state.messagesByChat[chatId] || [];
    const last = remaining[remaining.length - 1];
    chat.lastMessage = last ? previewOf(last) : null;
    renderChatList($('search-input').value);
  }
  if (chatId === state.activeChatId) {
    renderMessages();
    updatePinnedBanner();
  }
}

function onRead({ chatId, userId, lastReadAt }) {
  (state.readsByChat[chatId] ||= {})[userId] = lastReadAt;
  if (chatId === state.activeChatId) renderMessages();
}

function onPin({ chatId, pinnedMessageId }) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (chat) chat.pinnedMessageId = pinnedMessageId;
  if (chatId === state.activeChatId) updatePinnedBanner();
}

// A group was renamed / gained or lost members.
function onChatUpdated(updated) {
  const idx = state.chats.findIndex((c) => c.id === updated.id);
  if (idx !== -1) {
    // Preserve client-only fields not present in the server view.
    state.chats[idx] = { ...state.chats[idx], ...updated };
  } else {
    state.chats.push(updated);
  }
  renderChatList($('search-input').value);
  if (updated.id === state.activeChatId) {
    $('chat-title').textContent = updated.title;
    paintAvatar($('chat-avatar'), updated.title, updated.avatarColor);
    refreshHeaderStatus();
  }
}

function onChatRemoved(chatId) {
  state.chats = state.chats.filter((c) => c.id !== chatId);
  delete state.messagesByChat[chatId];
  if (state.activeChatId === chatId) {
    state.activeChatId = null;
    $('chat-view').classList.add('hidden');
    $('empty-state').classList.remove('hidden');
  }
  renderChatList($('search-input').value);
}

// Tell the server we've read everything in this chat.
function markChatRead(chatId) {
  wsSend({ type: 'read', chatId });
  const last = state.messagesByChat[chatId];
  if (last && last.length) {
    (state.readsByChat[chatId] ||= {})[state.me.id] = last[last.length - 1].createdAt;
  }
}

function onProfileUpdated(user) {
  const idx = state.users.findIndex((u) => u.id === user.id);
  if (idx !== -1) state.users[idx] = user;
  else state.users.push(user);
  // Refresh any direct chats that show this person's name/color.
  for (const chat of state.chats) {
    if (chat.type === 'direct' && chat.peerId === user.id) {
      chat.title = user.displayName;
      chat.avatarColor = user.avatarColor;
    }
  }
  renderChatList($('search-input').value);
  if (state.activeChatId) {
    const active = state.chats.find((c) => c.id === state.activeChatId);
    if (active && active.peerId === user.id) {
      $('chat-title').textContent = user.displayName;
      paintAvatar($('chat-avatar'), user.displayName, user.avatarColor);
    }
  }
}

function onTyping({ chatId, userId }) {
  if (chatId !== state.activeChatId) return;
  clearTimeout(state.typingTimers[chatId]);
  state.typingChatUser = userId;
  renderTyping(userId);
  state.typingTimers[chatId] = setTimeout(() => clearTypingFor(chatId), 3000);
}
function clearTypingFor(chatId) {
  clearTimeout(state.typingTimers[chatId]);
  state.typingChatUser = null;
  const t = $('typing-row');
  if (t) t.remove();
  refreshHeaderStatus();
}

function onPresence(userId, online, lastSeen) {
  if (online) {
    state.online.add(userId);
  } else {
    state.online.delete(userId);
    if (lastSeen) state.lastSeen[userId] = lastSeen;
  }
  renderChatList($('search-input').value);
  refreshHeaderStatus();
}

// ============================ CHAT LIST ============================
function renderChatList(filter = '') {
  const container = $('chat-list');
  container.innerHTML = '';
  const term = filter.trim().toLowerCase();

  let visible = state.chats.filter((c) => !term || c.title.toLowerCase().includes(term));

  // Folder filtering.
  visible = visible.filter((c) => {
    const archived = state.archivedChats.has(c.id);
    if (state.folder === 'archived') return archived;
    if (archived) return false; // hide archived from other folders
    if (state.folder === 'direct') return c.type === 'direct';
    if (state.folder === 'group') return c.type === 'group';
    return true; // 'all'
  });

  // Pinned chats float to the top (keeping recency order within each group).
  visible.sort((a, b) => {
    const pa = state.pinnedChats.has(a.id) ? 1 : 0;
    const pb = state.pinnedChats.has(b.id) ? 1 : 0;
    if (pa !== pb) return pb - pa;
    return b.updatedAt - a.updatedAt;
  });

  if (!visible.length) {
    container.appendChild(el('div', 'modal-hint', term ? 'No chats found' : 'No chats here yet'));
    return;
  }

  for (const chat of visible) {
    const item = el('div', 'chat-item');
    if (chat.id === state.activeChatId) item.classList.add('active');

    const avatar = el('div', 'avatar');
    paintAvatar(avatar, chat.title, chat.avatarColor);
    if (chat.type === 'direct' && state.online.has(chat.peerId)) {
      avatar.appendChild(el('span', 'presence-dot'));
    }

    const meta = el('div', 'chat-meta');
    const row = el('div', 'chat-row');
    const nameWrap = el('div', 'chat-tags');
    if (state.pinnedChats.has(chat.id)) nameWrap.appendChild(el('span', 'chat-tag', '📌'));
    if (state.mutedChats.has(chat.id)) nameWrap.appendChild(el('span', 'chat-tag', '🔕'));
    nameWrap.appendChild(el('div', 'chat-name', chat.title));
    row.appendChild(nameWrap);
    if (chat.lastMessage) row.appendChild(el('div', 'chat-time', fmtTime(chat.lastMessage.createdAt)));
    meta.appendChild(row);

    let preview = 'No messages yet';
    if (chat.lastMessage) {
      const mine = chat.lastMessage.senderId === state.me.id;
      preview = (mine ? 'You: ' : '') + chat.lastMessage.text;
    }
    const bottom = el('div', 'chat-bottom');
    bottom.appendChild(el('div', 'chat-preview', preview));
    const count = state.unread[chat.id] || 0;
    if (count > 0) {
      const badge = el('div', 'unread-badge', count > 99 ? '99+' : String(count));
      if (state.mutedChats.has(chat.id)) badge.style.background = 'var(--text-muted)';
      bottom.appendChild(badge);
    }
    meta.appendChild(bottom);

    item.append(avatar, meta);
    item.addEventListener('click', () => openChat(chat.id));
    container.appendChild(item);
  }
}

let sidebarSearchTimer = null;
$('search-input').addEventListener('input', (e) => {
  const term = e.target.value;
  renderChatList(term); // instant chat-title filtering
  clearTimeout(sidebarSearchTimer);
  const q = term.trim();
  if (q.length < 2) return;
  sidebarSearchTimer = setTimeout(() => searchAllMessages(q), 220);
});

// Global message search — appends a "Messages" section under the chat list.
async function searchAllMessages(q) {
  let results;
  try {
    ({ results } = await api(`/api/search?q=${encodeURIComponent(q)}`));
  } catch { return; }
  if ($('search-input').value.trim() !== q) return; // stale
  if (!results.length) return;
  const container = $('chat-list');
  container.appendChild(el('div', 'search-section', 'Messages'));
  for (const r of results) {
    const item = el('div', 'chat-item');
    const avatar = el('div', 'avatar');
    paintAvatar(avatar, r.chatTitle, '#65aadd');
    const meta = el('div', 'chat-meta');
    const row = el('div', 'chat-row');
    row.appendChild(el('div', 'chat-name', r.chatTitle));
    row.appendChild(el('div', 'chat-time', fmtTime(r.createdAt)));
    meta.appendChild(row);
    meta.appendChild(el('div', 'chat-preview', highlightSnippet(r.text, q)));
    item.append(avatar, meta);
    item.addEventListener('click', () => openChatAtMessage(r.chatId, r.messageId));
    container.appendChild(item);
  }
}

function highlightSnippet(text, q) {
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return text.slice(0, 60);
  const start = Math.max(0, i - 20);
  return (start > 0 ? '…' : '') + text.slice(start, start + 60);
}

// Open a chat and scroll to a specific (possibly older) message.
async function openChatAtMessage(chatId, messageId) {
  await openChat(chatId);
  for (let i = 0; i < 6; i++) {
    if (document.querySelector(`.message[data-id="${messageId}"]`)) break;
    const pg = state.pagination[chatId];
    if (!pg || !pg.hasMore) break;
    await loadOlderMessages();
  }
  jumpToMessage(messageId);
}

// ============================ OPEN / RENDER A CHAT ============================
async function openChat(chatId) {
  state.activeChatId = chatId;
  state.unread[chatId] = 0;
  cancelComposeContext();
  closeChatSearch();
  renderChatList($('search-input').value);
  $('empty-state').classList.add('hidden');
  $('chat-view').classList.remove('hidden');

  const chat = state.chats.find((c) => c.id === chatId);
  paintAvatar($('chat-avatar'), chat.title, chat.avatarColor);
  $('chat-title').textContent = chat.title;
  refreshHeaderStatus();

  // Make sure we know every member's name/color (some may have joined or
  // signed up after we loaded the app), so group messages never say "Someone".
  await ensureMembersKnown(chat);

  // Load the most recent page; older messages stream in as you scroll up.
  $('messages').innerHTML = '';
  const { messages, reads, hasMore } = await api(`/api/chats/${chatId}/messages?limit=50`);
  state.messagesByChat[chatId] = messages;
  state.readsByChat[chatId] = reads || {};
  state.pagination[chatId] = { hasMore: !!hasMore, loading: false };

  renderMessages();
  updatePinnedBanner();
  scrollMessagesToBottom();
  markChatRead(chatId);
  $('message-input').focus();
}

// Load an older page when the user scrolls to the top of the message list.
async function loadOlderMessages() {
  const chatId = state.activeChatId;
  const pg = state.pagination[chatId];
  const list = state.messagesByChat[chatId] || [];
  if (!pg || !pg.hasMore || pg.loading || !list.length) return;
  pg.loading = true;

  const container = $('messages');
  const prevHeight = container.scrollHeight;
  const oldest = list[0].createdAt;
  try {
    const { messages, hasMore } = await api(`/api/chats/${chatId}/messages?before=${oldest}&limit=50`);
    const existing = new Set(list.map((m) => m.id));
    const older = messages.filter((m) => !existing.has(m.id));
    state.messagesByChat[chatId] = [...older, ...list];
    pg.hasMore = !!hasMore;
    renderMessages();
    // Keep the viewport anchored where the user was reading.
    container.scrollTop = container.scrollHeight - prevHeight;
  } catch { /* leave as-is; will retry on next scroll */ }
  pg.loading = false;
}

$('messages').addEventListener('scroll', () => {
  if ($('messages').scrollTop < 60) loadOlderMessages();
});

function refreshHeaderStatus() {
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  if (!chat) return;
  const status = $('chat-status');

  if (state.typingChatUser && state.activeChatId === chat.id) {
    status.textContent = chat.type === 'group'
      ? `${nameOf(state.typingChatUser)} is typing…`
      : 'typing…';
    status.classList.add('online');
    return;
  }
  if (chat.type === 'group') {
    status.textContent = `${chat.members.length} members`;
    status.classList.remove('online');
  } else {
    const on = state.online.has(chat.peerId);
    status.textContent = on ? 'online' : fmtLastSeen(state.lastSeen[chat.peerId]);
    status.classList.toggle('online', on);
  }
}

function nameOf(userId) {
  if (userId === state.me.id) return 'You';
  const u = state.users.find((x) => x.id === userId);
  return u ? u.displayName : 'Unknown user';
}
function colorOf(userId) {
  const u = state.users.find((x) => x.id === userId);
  return u ? u.avatarColor : '#65aadd';
}

// Fetch + cache profiles for any chat members we don't know yet.
async function ensureMembersKnown(chat) {
  if (!chat) return;
  const known = new Set(state.users.map((u) => u.id));
  known.add(state.me.id);
  const missing = chat.members.some((id) => !known.has(id));
  if (!missing) return;
  try {
    const { members } = await api(`/api/chats/${chat.id}/members`);
    for (const u of members) {
      if (u.id !== state.me.id && !state.users.find((x) => x.id === u.id)) state.users.push(u);
    }
  } catch { /* fall back to "Unknown user" */ }
}

function renderMessages() {
  const container = $('messages');
  container.innerHTML = '';
  const msgs = state.messagesByChat[state.activeChatId] || [];
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  const isGroup = chat && chat.type === 'group';

  let lastDay = null;
  let lastSender = null;
  for (const m of msgs) {
    if (m.deleted) continue; // deleted messages leave no trace
    const day = fmtDay(m.createdAt);
    if (day !== lastDay) {
      container.appendChild(el('div', 'day-divider', day));
      lastDay = day;
      lastSender = null;
    }

    const out = m.senderId === state.me.id;
    const grouped = lastSender === m.senderId;
    const bubble = el('div', `message ${out ? 'out' : 'in'}`);
    bubble.dataset.id = m.id;
    if (grouped) bubble.classList.add(out ? 'grouped-out' : 'grouped-in');
    if (m.deleted) bubble.classList.add('deleted');

    // sender name (groups)
    if (isGroup && !out && !grouped && !m.deleted) {
      const s = el('div', 'sender', nameOf(m.senderId));
      s.style.color = colorOf(m.senderId);
      bubble.appendChild(s);
    }

    if (!m.deleted) {
      // forwarded label
      if (m.forwardedFrom) bubble.appendChild(el('div', 'forwarded', `Forwarded from ${m.forwardedFrom.name}`));
      // reply quote
      if (m.replyTo) bubble.appendChild(buildReplyQuote(m.replyTo));
      // attachment
      if (m.attachment) bubble.appendChild(buildAttachment(m.attachment));
    }

    // text
    if (m.deleted) {
      bubble.appendChild(el('span', 'text', 'This message was deleted'));
    } else if (m.text) {
      bubble.appendChild(el('span', 'text', m.text));
    }

    // meta line (edited + time + ticks)
    const time = el('span', 'time');
    if (m.editedAt && !m.deleted) time.appendChild(el('span', 'edited', 'edited'));
    time.appendChild(document.createTextNode(fmtTime(m.createdAt)));
    if (out && !m.deleted) time.appendChild(buildTicks(m, chat));
    bubble.appendChild(time);

    // reactions
    if (!m.deleted && m.reactions && Object.keys(m.reactions).length) {
      bubble.appendChild(buildReactions(m));
    }

    // hover menu button
    if (!m.deleted) {
      const menuBtn = el('button', 'msg-menu-btn');
      menuBtn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm0 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>';
      menuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openMessageMenu(m, menuBtn);
      });
      bubble.appendChild(menuBtn);
      bubble.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openMessageMenu(m, bubble, e);
      });
    }

    container.appendChild(bubble);
    lastSender = m.deleted ? null : m.senderId;
  }
}

// Who (besides me) has read up to this message's timestamp.
function readersOf(m, chat) {
  const reads = state.readsByChat[chat.id] || {};
  return chat.members.filter((id) => id !== state.me.id && (reads[id] || 0) >= m.createdAt);
}

function buildTicks(m, chat) {
  const others = chat.members.filter((id) => id !== state.me.id);
  const readers = readersOf(m, chat);
  // "Read" = everyone else has read it (double blue tick).
  const read = others.length > 0 && readers.length === others.length;
  const span = el('span', 'ticks' + (read ? ' read' : ''));
  span.innerHTML = read
    ? '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M0 13l1.4-1.4 4.6 4.6L4.6 17.6 0 13zm6 0l1.4-1.4 4.6 4.6L10.6 17.6 6 13zM11.6 16.2L20.8 7l1.4 1.4-10.6 10.6-1.4-1.4 1.4-1.4z"/></svg>'
    : '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg>';
  // In groups, show how many have seen it and who (on hover).
  if (chat.type === 'group' && readers.length) {
    span.title = 'Seen by ' + readers.map(nameOf).join(', ');
    if (!read) span.appendChild(el('span', 'seen-count', String(readers.length)));
  } else {
    span.title = read ? 'Read' : 'Sent';
  }
  return span;
}

function buildReplyQuote(replyId) {
  const orig = (state.messagesByChat[state.activeChatId] || []).find((x) => x.id === replyId);
  const q = el('div', 'reply-quote');
  q.appendChild(el('div', 'rq-name', orig ? nameOf(orig.senderId) : 'Message'));
  q.appendChild(el('div', 'rq-text', orig ? previewOf(orig).text || '…' : 'Original message'));
  if (orig) q.addEventListener('click', (e) => { e.stopPropagation(); jumpToMessage(orig.id); });
  return q;
}

function buildAttachment(a) {
  const url = mediaUrl(a.url);
  if (a.type === 'image') {
    const img = el('img', 'attach-image');
    img.src = url;
    img.loading = 'lazy';
    img.addEventListener('click', () => openLightbox(url, a.name));
    return img;
  }
  if (a.type === 'voice') {
    const wrap = el('div', 'attach-voice');
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.src = url;
    wrap.appendChild(audio);
    return wrap;
  }
  const link = el('a', 'attach-file');
  link.href = url;
  link.download = a.name || '';
  link.target = '_blank';
  const icon = el('div', 'file-icon');
  icon.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/></svg>';
  const info = el('div');
  info.appendChild(el('div', 'file-name', a.name || 'File'));
  info.appendChild(el('div', 'file-size', fmtSize(a.size)));
  link.append(icon, info);
  return link;
}

function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function buildReactions(m) {
  const wrap = el('div', 'reactions');
  for (const [emoji, users] of Object.entries(m.reactions)) {
    if (!users.length) continue;
    const mine = users.includes(state.me.id);
    const r = el('div', 'reaction' + (mine ? ' mine' : ''));
    r.appendChild(el('span', null, emoji));
    r.appendChild(el('span', 'rc-count', String(users.length)));
    r.addEventListener('click', (e) => { e.stopPropagation(); wsSend({ type: 'react', messageId: m.id, emoji }); });
    wrap.appendChild(r);
  }
  return wrap;
}

function renderTyping(userId) {
  let row = $('typing-row');
  if (!row) {
    row = el('div', 'typing-indicator');
    row.id = 'typing-row';
    $('messages').appendChild(row);
  }
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  row.textContent = chat && chat.type === 'group' ? `${nameOf(userId)} is typing…` : 'typing…';
  refreshHeaderStatus();
  scrollMessagesToBottom();
}

function scrollMessagesToBottom() {
  const c = $('messages');
  c.scrollTop = c.scrollHeight;
}

// ============================ SENDING ============================
function sendCurrentMessage() {
  const input = $('message-input');
  const text = input.value.trim();
  if (!text || !state.activeChatId) return;

  // Edit mode: update an existing message instead of sending a new one.
  if (state.editingId) {
    wsSend({ type: 'edit', messageId: state.editingId, text });
    input.value = '';
    autosizeInput();
    cancelComposeContext();
    return;
  }

  const replyTo = state.replyingTo ? state.replyingTo.id : null;
  input.value = '';
  autosizeInput();
  cancelComposeContext();
  sendMessagePayload({ text, replyTo });
}

// Optimistically render then send a message (text and/or attachment).
function sendMessagePayload({ text = '', replyTo = null, attachment = null, forwardedFrom = null, chatId = state.activeChatId }) {
  const tempId = 'tmp_' + Math.random().toString(36).slice(2);
  const optimistic = {
    id: tempId, tempId, chatId, senderId: state.me.id,
    text, createdAt: Date.now(),
    replyTo, attachment, forwardedFrom,
    reactions: {}, editedAt: null, deleted: false,
  };
  (state.messagesByChat[chatId] ||= []).push(optimistic);

  const chat = state.chats.find((c) => c.id === chatId);
  if (chat) {
    chat.lastMessage = previewOf(optimistic);
    chat.updatedAt = optimistic.createdAt;
    state.chats.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  if (chatId === state.activeChatId) {
    renderMessages();
    scrollMessagesToBottom();
  }
  renderChatList($('search-input').value);
  wsSend({ type: 'message', chatId, text, replyTo, attachment, forwardedFrom, tempId });
}

$('send-btn').addEventListener('click', sendCurrentMessage);
$('message-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendCurrentMessage();
  }
});
$('message-input').addEventListener('input', () => {
  autosizeInput();
  const now = Date.now();
  if (now - state.myTypingThrottle > 1500 && state.activeChatId) {
    state.myTypingThrottle = now;
    wsSend({ type: 'typing', chatId: state.activeChatId });
  }
});

// Grow the textarea with its content (up to the CSS max-height).
function autosizeInput() {
  const ta = $('message-input');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
}

// ============================ EMOJI PICKER ============================
const EMOJIS = [
  '😀','😁','😂','🤣','😊','😍','😘','😎','🤩','🥳','😉','🙃','😇','🤗','🤔','🙄',
  '😴','😭','😢','😡','😱','😬','😅','😏','🥺','😋','😜','🤪','😤','😈','🤝','🙏',
  '👍','👎','👏','🙌','💪','👌','✌️','🤞','👋','🫶','❤️','🧡','💛','💚','💙','💜',
  '🔥','✨','🎉','🎊','💯','⭐','🌟','💥','💔','💕','😻','🚀','🍕','☕','🎁','✅',
];
let emojiBuilt = false;
$('emoji-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const panel = $('emoji-panel');
  if (!emojiBuilt) {
    for (const emo of EMOJIS) {
      const b = el('button', null, emo);
      b.addEventListener('click', () => insertAtCursor(emo));
      panel.appendChild(b);
    }
    emojiBuilt = true;
  }
  panel.classList.toggle('hidden');
});
document.addEventListener('click', (e) => {
  if (e.target.id !== 'emoji-btn' && !$('emoji-panel').contains(e.target) && !e.target.closest('#emoji-btn')) {
    $('emoji-panel').classList.add('hidden');
  }
});

// ============================ IMAGE LIGHTBOX ============================
function openLightbox(url, name) {
  $('lightbox-img').src = url;
  const dl = $('lightbox-download');
  dl.href = url;
  dl.download = name || '';
  $('lightbox').classList.remove('hidden');
}
function closeLightbox() {
  $('lightbox').classList.add('hidden');
  $('lightbox-img').src = '';
}
$('lightbox-close').addEventListener('click', closeLightbox);
$('lightbox').addEventListener('click', (e) => { if (e.target.id === 'lightbox') closeLightbox(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('lightbox').classList.contains('hidden')) closeLightbox();
});

// Insert text at the cursor position in the message box.
function insertAtCursor(text) {
  const ta = $('message-input');
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
  ta.selectionStart = ta.selectionEnd = start + text.length;
  ta.focus();
  autosizeInput();
}

// ============================ COMPOSE CONTEXT (reply / edit) ============================
function startReply(m) {
  state.editingId = null;
  state.replyingTo = m;
  showComposeContext(`Reply to ${nameOf(m.senderId)}`, previewOf(m).text);
}
function startEdit(m) {
  state.replyingTo = null;
  state.editingId = m.id;
  $('message-input').value = m.text || '';
  autosizeInput();
  showComposeContext('Edit message', m.text || '');
  $('message-input').focus();
}
function showComposeContext(title, text) {
  $('cc-title').textContent = title;
  $('cc-text').textContent = text;
  $('compose-context').classList.remove('hidden');
  $('message-input').focus();
}
function cancelComposeContext() {
  state.replyingTo = null;
  state.editingId = null;
  $('compose-context').classList.add('hidden');
}
$('cc-cancel').addEventListener('click', () => {
  if (state.editingId) { $('message-input').value = ''; autosizeInput(); }
  cancelComposeContext();
});

// ============================ MESSAGE MENU + REACTIONS ============================
const msgMenu = $('msg-menu');
const reactionPicker = $('reaction-picker');

function openMessageMenu(m, anchor, evt) {
  closeFloatingMenus();
  const out = m.senderId === state.me.id;
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  const items = [];
  items.push({ icon: '😀', label: 'React', fn: () => openReactionPicker(m, anchor) });
  items.push({ icon: '↩️', label: 'Reply', fn: () => startReply(m) });
  if (m.text) items.push({ icon: '📋', label: 'Copy', fn: () => copyText(m.text) });
  items.push({ icon: '➡️', label: 'Forward', fn: () => openForward(m) });
  items.push({ icon: '📌', label: chat && chat.pinnedMessageId === m.id ? 'Unpin' : 'Pin', fn: () => togglePin(m) });
  if (out && m.text && !m.attachment) items.push({ icon: '✏️', label: 'Edit', fn: () => startEdit(m) });
  items.push({ icon: '🗑️', label: 'Delete for me', danger: true, fn: () => deleteForMe(m) });
  if (out) items.push({ icon: '🗑️', label: 'Delete for everyone', danger: true, fn: () => deleteForEveryone(m) });

  msgMenu.innerHTML = '';
  for (const it of items) {
    const row = el('div', 'dropdown-item' + (it.danger ? ' danger' : ''));
    row.appendChild(el('span', 'di-icon', it.icon));
    row.appendChild(el('span', null, it.label));
    row.addEventListener('click', () => { closeFloatingMenus(); it.fn(); });
    msgMenu.appendChild(row);
  }
  positionFloating(msgMenu, anchor, evt);
}

function openReactionPicker(m, anchor) {
  closeFloatingMenus();
  reactionPicker.innerHTML = '';
  for (const emoji of REACTION_EMOJIS) {
    const b = el('button', null, emoji);
    b.addEventListener('click', () => {
      wsSend({ type: 'react', messageId: m.id, emoji });
      closeFloatingMenus();
    });
    reactionPicker.appendChild(b);
  }
  positionFloating(reactionPicker, anchor);
}

function positionFloating(menu, anchor, evt) {
  menu.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let left = evt ? evt.clientX : rect.left;
  let top = (evt ? evt.clientY : rect.bottom) + 4;
  left = Math.min(left, window.innerWidth - mw - 10);
  if (top + mh > window.innerHeight - 10) top = Math.max(10, (evt ? evt.clientY : rect.top) - mh - 4);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}

function closeFloatingMenus() {
  msgMenu.classList.add('hidden');
  reactionPicker.classList.add('hidden');
  $('chat-menu').classList.add('hidden');
}
document.addEventListener('click', (e) => {
  if (!msgMenu.contains(e.target) && !reactionPicker.contains(e.target) &&
      !$('chat-menu').contains(e.target) && !e.target.closest('.msg-menu-btn') &&
      e.target.id !== 'chat-menu-btn') {
    closeFloatingMenus();
  }
});

// ---- message actions ----
function deleteForEveryone(m) {
  if (confirm('Delete this message for everyone?')) {
    wsSend({ type: 'delete', messageId: m.id, scope: 'everyone' });
  }
}
function deleteForMe(m) {
  // Hide it only on my side; remove the bubble immediately.
  wsSend({ type: 'delete', messageId: m.id, scope: 'me' });
  onMessageDeleted({ messageId: m.id, chatId: m.chatId || state.activeChatId });
}
function togglePin(m) {
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  const pinned = chat && chat.pinnedMessageId === m.id;
  wsSend({ type: 'pin', chatId: state.activeChatId, messageId: pinned ? null : m.id });
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); } catch { /* clipboard blocked */ }
}

function jumpToMessage(id) {
  const node = document.querySelector(`.message[data-id="${id}"]`);
  if (!node) return;
  node.scrollIntoView({ behavior: 'smooth', block: 'center' });
  node.classList.remove('flash');
  void node.offsetWidth; // restart animation
  node.classList.add('flash');
}

// ============================ PINNED BANNER ============================
function updatePinnedBanner() {
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  const banner = $('pinned-banner');
  if (!chat || !chat.pinnedMessageId) { banner.classList.add('hidden'); return; }
  const m = (state.messagesByChat[chat.id] || []).find((x) => x.id === chat.pinnedMessageId);
  banner.classList.remove('hidden');
  $('pinned-text').textContent = m ? previewOf(m).text : 'Pinned message';
  banner.onclick = () => m && jumpToMessage(m.id);
}
$('unpin-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  wsSend({ type: 'pin', chatId: state.activeChatId, messageId: null });
});

// ============================ ATTACHMENTS ============================
$('attach-btn').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  await uploadAndSend(file);
});

async function uploadAndSend(file, kind, duration) {
  try {
    const fd = new FormData();
    fd.append('file', file);
    if (kind) fd.append('kind', kind);
    if (duration) fd.append('duration', duration);
    const res = await fetch(API_BASE + '/api/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.token}` },
      body: fd,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Upload failed');
    sendMessagePayload({ attachment: data.attachment, replyTo: state.replyingTo?.id || null });
    cancelComposeContext();
  } catch (err) {
    alert(err.message);
  }
}

// ============================ VOICE MESSAGES ============================
$('mic-btn').addEventListener('click', startRecording);
$('rec-cancel').addEventListener('click', () => stopRecording(false));
$('rec-send').addEventListener('click', () => stopRecording(true));

async function startRecording() {
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    return alert('Voice recording is not supported in this browser.');
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    // Pick a container the current browser can actually record (Safari = mp4).
    const preferred = ['audio/webm', 'audio/mp4', 'audio/ogg'];
    const mimeType = preferred.find((t) => window.MediaRecorder.isTypeSupported?.(t));
    const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    rec.ondataavailable = (ev) => ev.data.size && chunks.push(ev.data);
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      clearInterval(state.recorder.timer);
      $('recording-bar').classList.add('hidden');
      if (state.recorder.send && chunks.length) {
        const type = rec.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type });
        const dur = Math.round((Date.now() - state.recorder.start) / 1000);
        const ext = type.includes('mp4') ? 'mp4' : type.includes('ogg') ? 'ogg' : 'webm';
        const file = new File([blob], `voice.${ext}`, { type });
        uploadAndSend(file, 'voice', dur);
      }
      state.recorder = null;
    };
    rec.start();
    state.recorder = { rec, send: false, start: Date.now(), timer: null };
    $('recording-bar').classList.remove('hidden');
    $('rec-time').textContent = '0:00';
    state.recorder.timer = setInterval(() => {
      const s = Math.floor((Date.now() - state.recorder.start) / 1000);
      $('rec-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    }, 250);
  } catch {
    alert('Could not access the microphone.');
  }
}
function stopRecording(send) {
  if (!state.recorder) return;
  state.recorder.send = send;
  state.recorder.rec.stop();
}

// ============================ CHAT HEADER MENU ============================
$('chat-menu-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  if (!chat) return;
  const menu = $('chat-menu');
  const muted = state.mutedChats.has(chat.id);
  const pinned = state.pinnedChats.has(chat.id);
  const archived = state.archivedChats.has(chat.id);
  const items = [
    { icon: '🔍', label: 'Search messages', fn: openChatSearch },
    { icon: muted ? '🔔' : '🔕', label: muted ? 'Unmute' : 'Mute', fn: () => toggleSet(state.mutedChats, chat.id) },
    { icon: '📌', label: pinned ? 'Unpin chat' : 'Pin chat', fn: () => toggleSet(state.pinnedChats, chat.id) },
    { icon: '🗂️', label: archived ? 'Unarchive' : 'Archive', fn: () => toggleSet(state.archivedChats, chat.id) },
    { icon: '🗑️', label: 'Delete chat', danger: true, fn: () => deleteChat(chat) },
  ];
  menu.innerHTML = '';
  for (const it of items) {
    const row = el('div', 'dropdown-item' + (it.danger ? ' danger' : ''));
    row.appendChild(el('span', 'di-icon', it.icon));
    row.appendChild(el('span', null, it.label));
    row.addEventListener('click', () => { menu.classList.add('hidden'); it.fn(); });
    menu.appendChild(row);
  }
  menu.classList.toggle('hidden');
});

function toggleSet(set, id) {
  if (set.has(id)) set.delete(id);
  else set.add(id);
  savePrefs();
  renderChatList($('search-input').value);
}

// Delete the whole conversation for both sides.
async function deleteChat(chat) {
  const who = chat.type === 'group' ? `the group "${chat.title}"` : `your chat with ${chat.title}`;
  if (!confirm(`Delete ${who} for everyone? This removes all messages and cannot be undone.`)) return;
  try {
    await api(`/api/chats/${chat.id}`, { method: 'DELETE' });
    onChatRemoved(chat.id); // server also broadcasts chat-removed to all members
  } catch (e) {
    alert(e.message);
  }
}

// ============================ IN-CHAT SEARCH ============================
$('chat-search-btn').addEventListener('click', openChatSearch);
$('chat-search-close').addEventListener('click', closeChatSearch);
$('chat-search-input').addEventListener('input', (e) => runChatSearch(e.target.value));
$('chat-search-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); stepChatSearch(e.shiftKey ? -1 : 1); }
  if (e.key === 'Escape') closeChatSearch();
});

function openChatSearch() {
  $('chat-search-bar').classList.remove('hidden');
  $('chat-search-input').value = '';
  $('chat-search-count').textContent = '';
  $('chat-search-input').focus();
}
function closeChatSearch() {
  $('chat-search-bar').classList.add('hidden');
  state.chatSearch = { active: false, term: '', matches: [], index: 0 };
}
function runChatSearch(term) {
  term = term.trim().toLowerCase();
  const msgs = state.messagesByChat[state.activeChatId] || [];
  const matches = term ? msgs.filter((m) => !m.deleted && (m.text || '').toLowerCase().includes(term)) : [];
  state.chatSearch = { active: true, term, matches, index: matches.length - 1 };
  $('chat-search-count').textContent = matches.length ? `${matches.length} found` : (term ? 'none' : '');
  if (matches.length) jumpToMessage(matches[matches.length - 1].id);
}
function stepChatSearch(dir) {
  const cs = state.chatSearch;
  if (!cs.matches.length) return;
  cs.index = (cs.index + dir + cs.matches.length) % cs.matches.length;
  $('chat-search-count').textContent = `${cs.index + 1} / ${cs.matches.length}`;
  jumpToMessage(cs.matches[cs.index].id);
}

// ============================ FOLDERS ============================
document.querySelectorAll('.folder-tab').forEach((t) =>
  t.addEventListener('click', () => {
    document.querySelectorAll('.folder-tab').forEach((x) => x.classList.toggle('active', x === t));
    state.folder = t.dataset.folder;
    renderChatList($('search-input').value);
  }),
);

// ============================ FORWARD ============================
const forwardModal = $('forward-backdrop');
let forwardSource = null;
function openForward(m) {
  forwardSource = m;
  const list = $('forward-list');
  list.innerHTML = '';
  for (const chat of state.chats) {
    const row = el('div', 'user-item');
    const avatar = el('div', 'avatar');
    paintAvatar(avatar, chat.title, chat.avatarColor);
    const info = el('div');
    info.appendChild(el('div', 'user-item-name', chat.title));
    info.appendChild(el('div', 'user-item-username', chat.type === 'group' ? 'Group' : '@' + (state.users.find((u) => u.id === chat.peerId)?.username || '')));
    row.append(avatar, info);
    row.addEventListener('click', () => doForward(chat.id));
    list.appendChild(row);
  }
  forwardModal.classList.remove('hidden');
}
function doForward(chatId) {
  const m = forwardSource;
  forwardModal.classList.add('hidden');
  const origName = m.forwardedFrom ? m.forwardedFrom.name : nameOf(m.senderId);
  sendMessagePayload({
    text: m.text || '',
    attachment: m.attachment || null,
    forwardedFrom: { name: origName },
    chatId,
  });
  if (chatId !== state.activeChatId) openChat(chatId);
}
$('forward-close').addEventListener('click', () => forwardModal.classList.add('hidden'));
forwardModal.addEventListener('click', (e) => { if (e.target === forwardModal) forwardModal.classList.add('hidden'); });

// ============================ CHAT INFO PANEL ============================
const infoModal = $('info-backdrop');
let infoAddMode = false;

$('chat-header-open').addEventListener('click', openChatInfo);
$('info-close').addEventListener('click', () => infoModal.classList.add('hidden'));
infoModal.addEventListener('click', (e) => { if (e.target === infoModal) infoModal.classList.add('hidden'); });

async function openChatInfo() {
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  if (!chat) return;
  infoAddMode = false;
  state.groupSelection.clear();

  paintAvatar($('info-avatar'), chat.title, chat.avatarColor);
  $('info-name').textContent = chat.title;
  $('info-heading').textContent = chat.type === 'group' ? 'Group Info' : 'Contact Info';

  const isGroup = chat.type === 'group';
  $('info-group').classList.toggle('hidden', !isGroup);

  if (isGroup) {
    $('info-sub').textContent = `${chat.members.length} members`;
    $('info-bio-row').classList.add('hidden');
    $('info-name-input').value = chat.title;
    await renderMembers(chat);
  } else {
    // Direct chat: show the peer's profile.
    const peer = state.users.find((u) => u.id === chat.peerId);
    $('info-sub').textContent = '@' + (peer?.username || '');
    const bio = peer?.bio || '';
    $('info-bio-row').classList.toggle('hidden', !bio);
    $('info-bio').textContent = bio;
  }
  infoModal.classList.remove('hidden');
}

async function renderMembers(chat) {
  const box = $('info-members');
  box.innerHTML = '';
  let data;
  try {
    data = await api(`/api/chats/${chat.id}/members`);
  } catch { return; }
  $('info-members-count').textContent = `${data.members.length} members`;
  $('info-add-btn').textContent = '+ Add';
  for (const u of data.members) {
    const row = el('div', 'user-item');
    const avatar = el('div', 'avatar');
    paintAvatar(avatar, u.displayName, u.avatarColor);
    const info = el('div');
    info.appendChild(el('div', 'user-item-name', u.displayName + (u.id === state.me.id ? ' (you)' : '')));
    info.appendChild(el('div', 'user-item-username', '@' + u.username));
    row.append(avatar, info);
    if (u.id === data.createdBy) row.appendChild(el('div', 'member-role', 'creator'));
    box.appendChild(row);
  }
}

// Rename group.
$('info-rename-btn').addEventListener('click', async () => {
  const name = $('info-name-input').value.trim();
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  if (!name || !chat) return;
  try {
    await api(`/api/chats/${chat.id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
    // chat-updated broadcast refreshes everything; update title locally too.
    $('info-name').textContent = name;
  } catch (e) { alert(e.message); }
});

// Add members: switch the member list into a selectable picker.
$('info-add-btn').addEventListener('click', async () => {
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  if (!chat) return;
  if (!infoAddMode) {
    infoAddMode = true;
    state.groupSelection.clear();
    $('info-add-btn').textContent = 'Add selected';
    const box = $('info-members');
    box.innerHTML = '';
    const candidates = state.users.filter((u) => !chat.members.includes(u.id));
    if (!candidates.length) { box.appendChild(el('div', 'modal-hint', 'Everyone you know is already in this group.')); return; }
    for (const u of candidates) box.appendChild(userRow(u, { selectable: true }));
  } else {
    const memberIds = [...state.groupSelection];
    if (!memberIds.length) { infoAddMode = false; return renderMembers(chat); }
    try {
      await api(`/api/chats/${chat.id}/members`, { method: 'POST', body: JSON.stringify({ memberIds }) });
      infoAddMode = false;
      await renderMembers(state.chats.find((c) => c.id === chat.id));
    } catch (e) { alert(e.message); }
  }
});

// Leave group.
$('info-leave-btn').addEventListener('click', async () => {
  const chat = state.chats.find((c) => c.id === state.activeChatId);
  if (!chat || !confirm(`Leave "${chat.title}"?`)) return;
  try {
    await api(`/api/chats/${chat.id}/leave`, { method: 'POST' });
    infoModal.classList.add('hidden');
    onChatRemoved(chat.id);
  } catch (e) { alert(e.message); }
});

// ============================ NEW CHAT MODAL ============================
const modal = $('modal-backdrop');
async function openModal() {
  state.groupSelection.clear();
  $('group-name').value = '';
  $('user-search').value = '';
  switchTab('direct');
  modal.classList.remove('hidden');
  setTimeout(() => $('user-search').focus(), 50);
  // Refresh the user list each time so people who signed up *after* you
  // logged in still show up (the list is otherwise only loaded at login).
  try {
    await loadUsers();
  } catch { /* keep whatever we already had */ }
  renderUserLists();
}
function closeModal() { modal.classList.add('hidden'); }

$('new-chat-btn').addEventListener('click', openModal);
$('modal-close').addEventListener('click', closeModal);
modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });

function switchTab(tab) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  $('tab-direct').classList.toggle('hidden', tab !== 'direct');
  $('tab-group').classList.toggle('hidden', tab !== 'group');
}
document.querySelectorAll('.tab').forEach((t) =>
  t.addEventListener('click', () => switchTab(t.dataset.tab)),
);

function userRow(user, { selectable } = {}) {
  const row = el('div', 'user-item');
  const avatar = el('div', 'avatar');
  paintAvatar(avatar, user.displayName, user.avatarColor);
  const info = el('div');
  info.appendChild(el('div', 'user-item-name', user.displayName));
  info.appendChild(el('div', 'user-item-username', '@' + user.username));
  row.append(avatar, info);

  if (selectable) {
    const check = el('div', 'check');
    row.appendChild(check);
    row.addEventListener('click', () => {
      if (state.groupSelection.has(user.id)) {
        state.groupSelection.delete(user.id);
        row.classList.remove('selected');
        check.textContent = '';
      } else {
        state.groupSelection.add(user.id);
        row.classList.add('selected');
        check.textContent = '✓';
      }
    });
  } else {
    row.addEventListener('click', () => startDirectChat(user.id));
  }
  return row;
}

function renderUserLists() {
  // Group tab always shows every known user (selectable).
  const group = $('group-user-list');
  group.innerHTML = '';
  for (const u of state.users) group.appendChild(userRow(u, { selectable: true }));
  // Contacts tab starts with the full list, then narrows as you type.
  renderContacts(state.users, '');
}

// Render the Contacts tab results. `query` is the raw search term (for the
// "start chat with @handle" fallback when nobody matches).
function renderContacts(users, query) {
  const direct = $('user-list');
  direct.innerHTML = '';

  if (users.length > 0) {
    for (const u of users) direct.appendChild(userRow(u, { selectable: false }));
    return;
  }

  // No matches.
  const term = (query || '').trim().replace(/^@/, '');
  if (term) {
    const hint = el('div', 'modal-hint', `No user matching "${term}".`);
    direct.appendChild(hint);
    // Offer an exact-username lookup in case they're not in the cached list.
    const tryBtn = el('div', 'user-item');
    tryBtn.style.cursor = 'pointer';
    const avatar = el('div', 'avatar');
    paintAvatar(avatar, term, '#65aadd');
    const info = el('div');
    info.appendChild(el('div', 'user-item-name', `Start chat with @${term}`));
    info.appendChild(el('div', 'user-item-username', 'Look up this exact username'));
    tryBtn.append(avatar, info);
    tryBtn.addEventListener('click', () => startChatByUsername(term));
    direct.appendChild(tryBtn);
  } else if (state.users.length === 0) {
    direct.appendChild(el('div', 'modal-hint', 'No other users yet. Open this app in another browser and sign up to chat!'));
  }
}

let userSearchTimer = null;
$('user-search').addEventListener('input', (e) => {
  const q = e.target.value.trim();
  clearTimeout(userSearchTimer);
  userSearchTimer = setTimeout(async () => {
    if (!q) return renderContacts(state.users, '');
    try {
      const { users } = await api(`/api/users/search?q=${encodeURIComponent(q)}`);
      renderContacts(users, q);
    } catch {
      // Fall back to filtering the cached list client-side.
      const low = q.toLowerCase().replace(/^@/, '');
      const local = state.users.filter(
        (u) => u.username.toLowerCase().includes(low) || u.displayName.toLowerCase().includes(low),
      );
      renderContacts(local, q);
    }
  }, 180);
});

// Resolve an exact username to a user, then open a chat with them.
async function startChatByUsername(username) {
  try {
    const { user } = await api(`/api/users/by-username/${encodeURIComponent(username)}`);
    if (!state.users.find((u) => u.id === user.id)) state.users.push(user);
    await startDirectChat(user.id);
  } catch (err) {
    alert(err.message || `No user named @${username}`);
  }
}

async function startDirectChat(userId) {
  const { chat } = await api('/api/chats/direct', {
    method: 'POST',
    body: JSON.stringify({ userId }),
  });
  if (!state.chats.find((c) => c.id === chat.id)) {
    state.chats.unshift(chat);
  }
  closeModal();
  renderChatList();
  openChat(chat.id);
}

$('create-group-btn').addEventListener('click', async () => {
  const name = $('group-name').value.trim();
  if (!name) return;
  const memberIds = [...state.groupSelection];
  if (memberIds.length === 0) return;
  try {
    const { chat } = await api('/api/chats/group', {
      method: 'POST',
      body: JSON.stringify({ name, memberIds }),
    });
    if (!state.chats.find((c) => c.id === chat.id)) state.chats.unshift(chat);
    closeModal();
    renderChatList();
    openChat(chat.id);
  } catch (err) {
    alert(err.message);
  }
});

// ============================ NOTIFICATIONS ============================
window.addEventListener('focus', () => {
  state.windowFocused = true;
  // Reading the open chat clears its unread badge + sends a read receipt.
  if (state.activeChatId) {
    state.unread[state.activeChatId] = 0;
    renderChatList($('search-input').value);
    markChatRead(state.activeChatId);
  }
});
window.addEventListener('blur', () => { state.windowFocused = false; });

// Show a desktop notification for an incoming message (if enabled & permitted).
function notify(message) {
  if (!state.notifications) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;

  const chat = state.chats.find((c) => c.id === message.chatId);
  const title = chat ? chat.title : 'New message';
  const senderName = chat && chat.type === 'group' ? `${nameOf(message.senderId)}: ` : '';
  try {
    const n = new Notification(title, {
      body: senderName + previewOf(message).text,
      tag: message.chatId,
    });
    n.onclick = () => {
      window.focus();
      openChat(message.chatId);
      n.close();
    };
  } catch { /* some browsers throw if not user-gesture; ignore */ }
}

// Request browser permission; returns true if granted.
async function ensureNotifyPermission() {
  if (!('Notification' in window)) {
    alert('This browser does not support notifications.');
    return false;
  }
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') {
    alert('Notifications are blocked in your browser settings.');
    return false;
  }
  const res = await Notification.requestPermission();
  return res === 'granted';
}

// ============================ WEB PUSH ============================
// Register a push-only service worker and wire click-to-open.
async function initPush() {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('/sw.js');
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'open-chat' && e.data.chatId) {
        window.focus();
        openChat(e.data.chatId);
      }
    });
    // Re-subscribe on login if the user already has notifications on.
    if (state.notifications && 'Notification' in window && Notification.permission === 'granted') {
      subscribeToPush().catch(() => {});
    }
  } catch { /* SW unsupported — in-app notifications still work */ }
}

async function subscribeToPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  const reg = await navigator.serviceWorker.ready;
  const { key } = await api('/api/push/key');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(key),
    });
  }
  await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub }) });
}

async function unsubscribeFromPush() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await api('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) });
      await sub.unsubscribe();
    }
  } catch { /* ignore */ }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

// ============================ SETTINGS MODAL ============================
const settingsModal = $('settings-backdrop');
let settingsColor = null;

function openSettings() {
  $('settings-error').textContent = '';
  $('set-displayname').value = state.me.displayName;
  $('set-username').value = state.me.username;
  $('set-bio').value = state.me.bio || '';
  $('set-lastseen').checked = state.me.showLastSeen !== false;
  $('set-notifications').checked = state.notifications;
  $('set-curpass').value = '';
  $('set-newpass').value = '';
  settingsColor = state.me.avatarColor;
  renderColorPicker();
  updateSettingsAvatar();
  settingsModal.classList.remove('hidden');
}
function closeSettings() { settingsModal.classList.add('hidden'); }

function updateSettingsAvatar() {
  paintAvatar($('settings-avatar'), $('set-displayname').value || state.me.displayName, settingsColor);
}

function renderColorPicker() {
  const picker = $('color-picker');
  picker.innerHTML = '';
  for (const color of AVATAR_COLORS) {
    const sw = el('div', 'color-swatch');
    sw.style.background = color;
    if (color.toLowerCase() === (settingsColor || '').toLowerCase()) sw.classList.add('selected');
    sw.addEventListener('click', () => {
      settingsColor = color;
      renderColorPicker();
      updateSettingsAvatar();
    });
    picker.appendChild(sw);
  }
}

$('me-open-settings').addEventListener('click', openSettings);
$('settings-btn').addEventListener('click', openSettings);
$('settings-close').addEventListener('click', closeSettings);
settingsModal.addEventListener('click', (e) => { if (e.target === settingsModal) closeSettings(); });
$('set-displayname').addEventListener('input', updateSettingsAvatar);

// Toggling notifications on requires browser permission.
$('set-notifications').addEventListener('change', async (e) => {
  if (e.target.checked) {
    const ok = await ensureNotifyPermission();
    if (!ok) { e.target.checked = false; return; }
    // Apply immediately (no need to hit "Save"), and confirm it visibly.
    state.notifications = true;
    savePrefs();
    subscribeToPush().catch(() => {});
    try {
      new Notification('Notifications enabled ✓', {
        body: "You'll be notified about new messages.",
      });
    } catch { /* ignore */ }
  } else {
    state.notifications = false;
    savePrefs();
    unsubscribeFromPush().catch(() => {});
  }
});

$('settings-save').addEventListener('click', async () => {
  const err = $('settings-error');
  err.textContent = '';
  const body = {
    displayName: $('set-displayname').value.trim(),
    username: $('set-username').value.trim(),
    bio: $('set-bio').value.trim(),
    avatarColor: settingsColor,
    showLastSeen: $('set-lastseen').checked,
  };
  const newPass = $('set-newpass').value;
  if (newPass) {
    body.newPassword = newPass;
    body.currentPassword = $('set-curpass').value;
  }
  try {
    const { user } = await api('/api/me', { method: 'PATCH', body: JSON.stringify(body) });
    state.me = user;
    // Persist the notifications preference to the server (synced across devices).
    state.notifications = $('set-notifications').checked;
    savePrefs();
    // Subscribe/unsubscribe for push so notifications work when the tab is closed.
    if (state.notifications) subscribeToPush().catch(() => {});
    else unsubscribeFromPush().catch(() => {});
    renderMe();
    closeSettings();
  } catch (e2) {
    err.textContent = e2.message;
  }
});

// ============================ INIT ============================
(async function init() {
  renderAuthMode();
  if (state.token) {
    try {
      const { user } = await api('/api/me');
      state.me = user;
      await enterApp();
      return;
    } catch {
      localStorage.removeItem('tg_token');
      state.token = null;
    }
  }
  $('auth-screen').classList.remove('hidden');
})();
