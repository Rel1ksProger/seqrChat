"use strict";
/* seqrChat — клиент.
 * Ключ находится только в #fragment ссылки, сервер его не видит.
 * Каждое событие (текст, файл по частям, реакции, «печатает…», прочтение)
 * шифруется AES-GCM-256 в браузере и отправляется как base64url(iv‖ct‖tag).
 * История хранится локально в IndexedDB и никуда не выгружается.
 */

const SC = window.SeqrCrypto;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const CHUNK_BYTES = 24 * 1024;

const EMOJIS = [
  "😀", "😃", "😄", "😁", "😆", "😅", "😂", "🤣", "😊", "🙂", "🙃", "😉", "😍", "🥰", "😘", "😋",
  "😎", "🤩", "🤔", "🤨", "😐", "😑", "😶", "😴", "🥱", "😢", "😭", "😤", "😡", "🥴", "😱", "😨",
  "🤯", "🥳", "😇", "🤗", "🫡", "🤝", "👍", "👎", "👏", "🙌", "🙏", "💪", "❤️", "🧡", "💛", "💚",
  "💙", "💜", "🖤", "🔥", "✨", "🎉", "🎂", "🎁", "☕", "🍕", "🍎", "🌹", "🌙", "☀️", "⚡", "✅",
  "❌", "👀",
];
const QUICK_REACTIONS = ["❤️", "👍", "😂", "😮", "😢", "🔥", "🎉", "🙏"];

const $ = (id) => document.getElementById(id);

// ---------- элементы ----------
const setupEl = $("setup");
const setupError = $("setupError");
const createKeyBtn = $("createKey");
const linkBox = $("linkBox");
const baseUrlRow = $("baseUrlRow");
const baseUrlSelect = $("baseUrlSelect");
const linkInput = $("linkInput");
const linkHint = $("linkHint");
const copyBtn = $("copyBtn");
const startChatBtn = $("startChat");
const chatListEl = $("chatList");
const homeEmpty = $("homeEmpty");
const newGroupBtn = $("newGroupBtn");
const createGroupBox = $("createGroupBox");
const groupNameInput = $("groupNameInput");
const myNameInput = $("myNameInput");
const createGroupError = $("createGroupError");
const createGroupSubmit = $("createGroupSubmit");
const createGroupCancel = $("createGroupCancel");
const joinLinkInput = $("joinLinkInput");
const joinLinkBtn = $("joinLinkBtn");

const joinEl = $("join");
const joinTitle = $("joinTitle");
const joinSub = $("joinSub");
const joinNameInput = $("joinNameInput");
const joinError = $("joinError");
const joinSubmit = $("joinSubmit");
const joinCancel = $("joinCancel");

const chatEl = $("chat");
const backBtn = $("backBtn");
const avatarEl = $("avatar");
const chatTitleEl = $("chatTitle");
const chatTypeBadge = $("chatTypeBadge");
const presenceEl = $("presence");
const searchBtn = $("searchBtn");
const menuBtn = $("menuBtn");
const menuEl = $("menu");
const menuCopyLink = $("menuCopyLink");
const menuTheme = $("menuTheme");
const menuNotify = $("menuNotify");
const menuExport = $("menuExport");
const menuClear = $("menuClear");

const searchBar = $("searchBar");
const searchInput = $("searchInput");
const searchInfo = $("searchInfo");
const searchClose = $("searchClose");

const messagesEl = $("messages");
const scrollBottomEl = $("scrollBottom");

const composerContext = $("composerContext");
const contextIcon = $("contextIcon");
const contextTitle = $("contextTitle");
const contextPreview = $("contextPreview");
const contextCancel = $("contextCancel");

const recBar = $("recBar");
const recTime = $("recTime");
const recCancel = $("recCancel");
const recStop = $("recStop");

const emojiPanel = $("emojiPanel");
const form = $("form");
const attachBtn = $("attachBtn");
const fileInput = $("fileInput");
const emojiBtn = $("emojiBtn");
const micBtn = $("micBtn");
const input = $("input");
const sendBtn = $("send");
const dropOverlay = $("dropOverlay");
const toastEl = $("toast");

// ---------- состояние ----------
const state = {
  sid: "",
  uid: "",
  chats: [],                // локальный список чатов (IndexedDB store "chats")
  chat: null,               // активная запись чата
  pendingInviteChat: null,  // чат, для которого показана ссылка-приглашение
  pendingJoinChat: null,    // чат, ожидающий ввода имени
  myName: "",
  keyBytes: null,
  keyB64: null,
  channel: null,
  source: null,
  config: { lan: [], publicUrl: null },
  baseUrl: "",
  ready: false,
  messages: new Map(),      // id -> запись сообщения
  dom: new Map(),           // id -> DOM-узел
  blobs: new Map(),         // id -> Blob (файлы)
  objectUrls: new Map(),    // id -> blob URL
  seenEventIds: new Set(),  // id событий релея, уже обработанных в этой сессии
  ownSids: new Set(),       // sid этого браузера за прошлые сессии (свои эхо-события игнорируем)
  pendingSelf: new Set(),   // шифртексты своих событий в ожидании эха
  receiving: new Map(),     // id файла -> { chunks: Array, have: number, bytes: number }
  unreadIncoming: new Set(),
  replyTo: null,
  editingId: null,
  partnerOnline: false,
  partnerTyping: false,
  partnerTypingName: "",
  presenceKnown: false,
  presenceCount: 0,
  typingSent: false,
  typingResetTimer: null,
  partnerTypingTimer: null,
  lastPartnerSeen: 0,
  unread: 0,
  uploading: 0,
  chatEpoch: 0,
  searchQuery: "",
  notifyEnabled: false,
  eventChain: Promise.resolve(),
  recording: null,
  recTimer: null,
  voiceDuration: 0,
  lastSystemAt: 0,
};

// ---------- утилиты ----------
function randomId(nBytes = 9) {
  const b = new Uint8Array(nBytes);
  crypto.getRandomValues(b);
  return b64url.encode(b);
}

const b64url = {
  encode(bytes) {
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  decode(str) {
    const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
    const bin = atob(s + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  },
};

const TE = new TextEncoder();
const TD = new TextDecoder();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate();
}

function fmtDay(ts) {
  const d = new Date(ts);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startThat = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((startToday - startThat) / 86400000);
  if (diff === 0) return "Сегодня";
  if (diff === 1) return "Вчера";
  return d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + " Б";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(".", ",") + " КБ";
  return (n / 1048576).toFixed(2).replace(".", ",") + " МБ";
}

function fmtDuration(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
}

let toastTimer = null;
function toast(text) {
  toastEl.textContent = text;
  toastEl.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 3200);
}

function parseFragmentString(str) {
  const raw = String(str || "").replace(/^#/, "");
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const k = params.get("k");
  if (!k) return null;
  const group = params.get("g") === "1";
  const name = (params.get("n") || "").trim();
  return { keyB64: k, group, name };
}

function readInviteFragment() {
  return parseFragmentString(location.hash || "");
}

function buildHashForChat(chat) {
  const params = new URLSearchParams();
  params.set("k", chat.keyB64);
  if (chat.type === "group") {
    params.set("g", "1");
    params.set("n", chat.name || "Групповой чат");
  }
  return "#" + params.toString();
}

function makeInviteLink(chat) {
  if (!chat || !chat.keyB64 || !state.baseUrl) return "";
  return state.baseUrl + "/" + buildHashForChat(chat);
}

function chatDisplayName(chat) {
  if (!chat) return "seqrChat";
  return chat.name || (chat.type === "group" ? "Групповой чат" : "Чат для двоих");
}

function initialsOf(name) {
  const s = String(name || "?").trim();
  if (!s) return "?";
  const parts = s.split(/\s+/).filter(Boolean).slice(0, 2);
  return parts.map((p) => p[0].toUpperCase()).join("") || "?";
}

const AVATAR_COLORS = ["#e17076", "#7bc862", "#65aadd", "#a695e7", "#ee7aa6", "#faa774", "#6ec9cb", "#f2ad4b"];
function colorForString(s) {
  let h = 0;
  const t = String(s || "");
  for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function fmtListTime(ts) {
  const d = new Date(ts), now = new Date();
  if (dayKey(ts) === dayKey(now.getTime())) return fmtTime(ts);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  if (d.getFullYear() === now.getFullYear()) return dd + "." + mm;
  return dd + "." + mm + "." + String(d.getFullYear()).slice(-2);
}

// ---------- шифрование конвертов ----------
async function encryptEnvelope(env) {
  env.sid = state.sid;
  if (env.u === undefined) env.u = state.uid;
  if (env.uname === undefined && state.myName) env.uname = state.myName;
  const plain = TE.encode(JSON.stringify(env));
  const packed = await SC.encrypt(state.keyBytes, plain);
  return b64url.encode(packed);
}

async function decryptEnvelope(ct) {
  const packed = b64url.decode(ct);
  const plain = await SC.decrypt(state.keyBytes, packed);
  return JSON.parse(TD.decode(plain));
}

async function sendEnvelope(env, ephemeral = false) {
  const ct = await encryptEnvelope(env);
  state.pendingSelf.add(ct);
  if (state.pendingSelf.size > 4000) {
    state.pendingSelf.delete(state.pendingSelf.values().next().value);
  }
  try {
    const res = await fetch("/api/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ c: state.channel, ct, e: ephemeral ? 1 : 0 }),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json().catch(() => ({}));
  } catch (err) {
    state.pendingSelf.delete(ct);
    throw err;
  }
}

// ---------- IndexedDB ----------
const DB_NAME = "seqrchat";
const DB_VER = 2;
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("IndexedDB недоступна"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("messages")) db.createObjectStore("messages", { keyPath: "id" });
      if (!db.objectStoreNames.contains("files")) db.createObjectStore("files", { keyPath: "id" });
      if (!db.objectStoreNames.contains("chats")) db.createObjectStore("chats", { keyPath: "channel" });
    };
    req.onblocked = () => reject(new Error("IndexedDB обновляется: закройте другие вкладки seqrChat и обновите страницу"));
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try { db.close(); } catch (_) {}
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error("Ошибка IndexedDB"));
  });
  return dbPromise;
}

async function dbPut(store, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Ошибка записи"));
    tx.onabort = () => reject(tx.error || new Error("Запись отменена"));
  });
}

async function dbGet(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, "readonly").objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Ошибка чтения"));
  });
}

async function dbDelete(store, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Ошибка удаления"));
  });
}

async function dbGetAll(store) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, "readonly").objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error("Ошибка чтения"));
  });
}

let dbWarned = false;
function persistMsg(msg) {
  dbPut("messages", msg).catch((err) => {
    if (!dbWarned) {
      dbWarned = true;
      toast("История не сохраняется на устройстве: " + (err && err.message ? err.message : err));
    }
  });
}

function saveChatRecord(chat) {
  if (!chat) return;
  dbPut("chats", chat).catch((err) => {
    if (!dbWarned) {
      dbWarned = true;
      toast("Список чатов не сохраняется на устройстве: " + (err && err.message ? err.message : err));
    }
  });
}

async function loadChatRecords() {
  try {
    const list = await dbGetAll("chats");
    return (list || []).filter((c) => c && c.channel && c.keyB64).map((c) => ({
      channel: c.channel,
      keyB64: c.keyB64,
      name: c.name || (c.type === "group" ? "Групповой чат" : "Чат для двоих"),
      type: c.type === "group" ? "group" : "direct",
      myName: c.myName || "",
      createdAt: c.createdAt || 0,
      lastTs: c.lastTs || 0,
      lastPreview: c.lastPreview || "",
      lastSender: c.lastSender || "",
      unread: c.unread || 0,
    }));
  } catch (e) {
    console.warn("loadChatRecords:", e);
    return [];
  }
}

function findChatRecord(channel) {
  return state.chats.find((c) => c.channel === channel) || null;
}

// Реакции: старый формат {me:bool, them:bool} -> массив uid участников
function normalizeReactions(rec) {
  const raw = (rec && rec.reactions) || {};
  const out = {};
  for (const [emoji, v] of Object.entries(raw)) {
    if (Array.isArray(v)) {
      const arr = [...new Set(v.filter((x) => typeof x === "string" && x))];
      if (arr.length) out[emoji] = arr;
    } else if (v && typeof v === "object") {
      const arr = [];
      if (v.me) arr.push(state.uid || "__me__");
      if (v.them) arr.push("__other__");
      if (arr.length) out[emoji] = arr;
    }
  }
  if (rec) rec.reactions = out;
  return out;
}

// ---------- отрисовка сообщений ----------
function sortedMessages() {
  return [...state.messages.values()].sort((a, b) => (a.ts - b.ts) || (a.id < b.id ? -1 : 1));
}

function authorLabel(rec) {
  if (!rec) return "Сообщение";
  if (rec.mine) return "Вы";
  return rec.authorName || "Собеседник";
}

function replyPreviewText(rec) {
  if (!rec) return "Сообщение недоступно";
  if (rec.deleted) return "Сообщение удалено";
  if (rec.kind === "file" && rec.file) {
    if (rec.file.voice) return "🎤 Голосовое сообщение";
    if ((rec.file.mime || "").startsWith("image/")) return "🖼 " + (rec.file.name || "изображение");
    return "📎 " + (rec.file.name || "файл");
  }
  return rec.text || "";
}

// SVG-галочки в стиле Telegram (рисуются рядом со временем в правом нижнем углу пузыря)
const TICK_SVGS = {
  sending: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.2 1.4"/></svg>',
  sent: '<svg viewBox="0 0 18 12" width="16" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 6.3l3.3 3.3 6-6.4"/></svg>',
  read: '<svg viewBox="0 0 22 12" width="18" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1 6.3l3.3 3.3 6-6.4"/><path d="M8 6.3l3.3 3.3 6-6.4"/></svg>',
  failed: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M8 4.5v4"/><circle cx="8" cy="11.2" r=".9" fill="currentColor" stroke="none"/></svg>',
};

function ticksInfo(rec) {
  switch (rec.status) {
    case "sending": return { title: "Отправляется", cls: "sending", svg: TICK_SVGS.sending };
    case "failed": return { title: "Не отправлено — нажмите, чтобы повторить", cls: "failed", svg: TICK_SVGS.failed };
    case "read": return { title: "Прочитано", cls: "read", svg: TICK_SVGS.read };
    default: return { title: "Отправлено", cls: "sent", svg: TICK_SVGS.sent };
  }
}

function fileStatusText(msg) {
  const f = msg.file || {};
  if (msg.mine) {
    if (msg.status === "sending") return "Отправка… " + Math.round((msg.progress || 0) * 100) + "%";
    if (msg.status === "failed") return "Не отправлено — нажмите «!», чтобы повторить";
    return "";
  }
  if (!f.ready) {
    if (f.missing) return "Файл не получен — попросите отправить заново";
    return "Загрузка… " + Math.round((msg.progress || 0) * 100) + "%";
  }
  return "";
}

function buildFilePlaceholder(msg) {
  const f = msg.file || {};
  const box = el("div", "file-card");
  box.appendChild(el("div", "file-icon", f.voice ? "🎤" : "📎"));
  const info = el("div", "file-info");
  info.appendChild(el("div", "file-name", f.name || (f.voice ? "Голосовое сообщение" : "файл")));
  info.appendChild(el("div", "file-size", fmtSize(f.size || 0)));
  box.appendChild(info);
  return box;
}

function buildFileContent(msg) {
  const wrap = el("div", "msg-content file-content");
  const f = msg.file || {};
  const url = state.objectUrls.get(msg.id);
  const ready = !!(f.ready && url);

  if (f.voice) {
    if (ready) {
      const audio = el("audio");
      audio.controls = true;
      audio.preload = "metadata";
      audio.src = url;
      audio.addEventListener("click", (e) => e.stopPropagation());
      wrap.appendChild(audio);
      wrap.appendChild(el("div", "file-sub", "Голосовое · " + fmtDuration(f.duration || 0)));
    } else {
      wrap.appendChild(buildFilePlaceholder(msg));
    }
  } else if ((f.mime || "").startsWith("image/")) {
    if (ready) {
      const img = el("img", "msg-img");
      img.src = url;
      img.alt = f.name || "изображение";
      img.title = f.name || "";
      img.addEventListener("click", (e) => {
        e.stopPropagation();
        window.open(url, "_blank", "noopener");
      });
      wrap.appendChild(img);
      wrap.appendChild(el("div", "file-sub", f.name || "изображение"));
    } else {
      wrap.appendChild(buildFilePlaceholder(msg));
    }
  } else {
    const card = el("div", "file-card");
    card.appendChild(el("div", "file-icon", "📄"));
    const info = el("div", "file-info");
    info.appendChild(el("div", "file-name", f.name || "файл"));
    info.appendChild(el("div", "file-size", fmtSize(f.size || 0)));
    card.appendChild(info);
    if (ready) {
      const a = el("a", "file-dl", "⬇ Скачать");
      a.href = url;
      a.download = f.name || "file";
      a.addEventListener("click", (e) => e.stopPropagation());
      card.appendChild(a);
    }
    wrap.appendChild(card);
  }

  const status = fileStatusText(msg);
  if (status) {
    wrap.appendChild(el("div", "file-progress" + (msg.status === "failed" || f.missing ? " error" : ""), status));
  }
  return wrap;
}

function buildMessageNode(msg) {
  const node = el("div", "msg " + (msg.mine ? "own" : "their") + (msg.deleted ? " is-deleted" : ""));
  node.dataset.id = msg.id;
  node.dataset.ts = String(msg.ts);
  const bubble = el("div", "bubble");

  if (state.chat && state.chat.type === "group" && !msg.mine) {
    const sender = el("div", "sender-name", msg.authorName || "Участник");
    sender.style.color = colorForString(msg.authorId || msg.authorName || "x");
    bubble.appendChild(sender);
  }

  if (msg.replyTo) {
    const orig = state.messages.get(msg.replyTo);
    const quote = el("div", "reply-quote");
    quote.dataset.goto = msg.replyTo;
    quote.appendChild(el("div", "reply-author", orig ? authorLabel(orig) : "Сообщение"));
    quote.appendChild(el("div", "reply-text", replyPreviewText(orig)));
    bubble.appendChild(quote);
  }

  if (msg.deleted) {
    bubble.appendChild(el("div", "msg-content deleted-text", "Сообщение удалено"));
  } else if (msg.kind === "file" && msg.file) {
    bubble.appendChild(buildFileContent(msg));
  } else {
    bubble.appendChild(el("div", "msg-content", msg.text || ""));
  }

  const meta = el("div", "meta");
  if (msg.editedTs && msg.kind === "text" && !msg.deleted) meta.appendChild(el("span", "edited", "изм."));
  meta.appendChild(el("span", "time", fmtTime(msg.ts)));
  if (msg.mine) {
    const info = ticksInfo(msg);
    const ticks = el("span", "ticks " + info.cls);
    ticks.title = info.title;
    ticks.innerHTML = info.svg;
    meta.appendChild(ticks);
  }
  bubble.appendChild(meta);

  const reactionsMap = normalizeReactions(msg);
  const reactions = Object.entries(reactionsMap).filter(([, users]) => Array.isArray(users) && users.length);
  if (reactions.length && !msg.deleted) {
    const row = el("div", "reactions");
    for (const [emoji, users] of reactions) {
      const count = users.length;
      const isMine = users.includes(state.uid);
      const chip = el("button", "reaction" + (isMine ? " mine" : ""), emoji + (count > 1 ? " " + count : ""));
      chip.type = "button";
      chip.dataset.emoji = emoji;
      chip.title = count > 1 ? "Реакция (" + count + ")" : "Переключить свою реакцию";
      row.appendChild(chip);
    }
    bubble.appendChild(row);
  }

  if (!msg.deleted) {
    const actions = el("div", "msg-actions");
    const add = (label, title, action) => {
      const b = el("button", "", label);
      b.type = "button";
      b.title = title;
      b.dataset.action = action;
      actions.appendChild(b);
    };
    add("↩", "Ответить", "reply");
    add("😀", "Реакция", "react");
    if (msg.mine && msg.kind === "text") add("✏️", "Изменить", "edit");
    if (msg.mine) add("🗑", "Удалить у всех", "delete");
    if (msg.kind === "text") add("⧉", "Копировать текст", "copy");
    if (msg.kind === "file" && msg.file && msg.file.ready) add("⬇", "Скачать", "download");
    bubble.appendChild(actions);
  }

  node.appendChild(bubble);
  return node;
}

function showEmpty() {
  const hint = el("div", "empty-hint");
  hint.appendChild(el("div", "empty-icon", "🔐"));
  hint.appendChild(el("div", "empty-title", "Пока сообщений нет"));
  hint.appendChild(el("div", "empty-sub", "Напишите первое сообщение — оно зашифруется прямо в браузере."));
  messagesEl.appendChild(hint);
}

function removeEmptyHint() {
  const h = messagesEl.querySelector(".empty-hint");
  if (h) h.remove();
}

function insertNodeSorted(node) {
  const ts = Number(node.dataset.ts) || 0;
  let before = null;
  for (const child of messagesEl.children) {
    if (child.classList.contains("msg") && Number(child.dataset.ts) > ts) {
      before = child;
      break;
    }
  }
  messagesEl.insertBefore(node, before);
}

function refreshDateDividers() {
  messagesEl.querySelectorAll(".date-divider").forEach((n) => n.remove());
  const msgs = [...messagesEl.children].filter(
    (c) => c.classList.contains("msg") && !c.classList.contains("search-hidden")
  );
  let prevDay = null;
  for (const m of msgs) {
    const ts = Number(m.dataset.ts) || 0;
    const day = dayKey(ts);
    if (day !== prevDay) {
      messagesEl.insertBefore(el("div", "date-divider", fmtDay(ts)), m);
      prevDay = day;
    }
  }
}

function applySearchFilter() {
  const q = state.searchQuery.trim().toLowerCase();
  let matches = 0;
  for (const msg of state.messages.values()) {
    const node = state.dom.get(msg.id);
    if (!node) continue;
    let hay;
    if (msg.deleted) hay = "сообщение удалено";
    else if (msg.kind === "file" && msg.file) hay = (msg.file.name || "") + " " + replyPreviewText(msg);
    else hay = msg.text || "";
    const hit = !q || hay.toLowerCase().includes(q);
    node.classList.toggle("search-hidden", !!q && !hit);
    node.classList.toggle("search-match", !!q && hit);
    if (q && hit) matches++;
  }
  searchInfo.textContent = q ? "найдено: " + matches : "";
  refreshDateDividers();
}

function isNearBottom() {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 140;
}

function scrollToBottom(smooth) {
  messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  updateScrollBtn();
}

function updateScrollBtn() {
  const dist = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  scrollBottomEl.classList.toggle("hidden", dist < 200);
  scrollBottomEl.textContent = state.unread > 0 ? "↓ " + state.unread : "↓";
}

function updateTitle() {
  const prefix = state.unread > 0 ? "(" + state.unread + ") " : "";
  document.title = state.chat ? prefix + chatDisplayName(state.chat) + " — seqrChat" : prefix + "seqrChat";
}

function insertMessageNode(msg, opts = {}) {
  removeEmptyHint();
  const node = buildMessageNode(msg);
  state.dom.set(msg.id, node);
  insertNodeSorted(node);
  if (state.searchQuery) applySearchFilter();
  else refreshDateDividers();
  const near = isNearBottom();
  if (opts.fromOther) {
    if (document.visibilityState !== "visible" || !near) {
      state.unread++;
      updateTitle();
    }
    if (near) scrollToBottom(false);
  } else {
    scrollToBottom(false);
  }
  updateScrollBtn();
  if (state.chat) updateActiveChatSummary();
}

function replaceMessageNode(msg, opts = {}) {
  const old = state.dom.get(msg.id);
  const node = buildMessageNode(msg);
  state.dom.set(msg.id, node);
  if (old && old.parentNode === messagesEl) {
    old.replaceWith(node);
  } else {
    insertNodeSorted(node);
  }
  if (state.searchQuery) applySearchFilter();
  else refreshDateDividers();
  if (!opts.keepScroll && isNearBottom()) scrollToBottom(false);
  updateScrollBtn();
}

function renderAllMessages() {
  messagesEl.innerHTML = "";
  state.dom.clear();
  const list = sortedMessages();
  if (!list.length) {
    showEmpty();
    updateScrollBtn();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const msg of list) {
    const node = buildMessageNode(msg);
    state.dom.set(msg.id, node);
    frag.appendChild(node);
  }
  messagesEl.appendChild(frag);
  if (state.searchQuery) applySearchFilter();
  else refreshDateDividers();
  scrollToBottom(false);
  updateScrollBtn();
}

function updateTicks(rec) {
  const node = state.dom.get(rec.id);
  if (!node) return;
  const cur = node.querySelector(".ticks");
  if (!cur) return;
  const info = ticksInfo(rec);
  cur.className = "ticks " + info.cls;
  cur.title = info.title;
  cur.innerHTML = info.svg;
}

function addSystemMessage(text) {
  const now = Date.now();
  if (now - state.lastSystemAt < 2000) return;
  state.lastSystemAt = now;
  removeEmptyHint();
  messagesEl.appendChild(el("div", "system-note", text));
  scrollToBottom(false);
}

// ---------- копирование ----------
async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {}
  try {
    const ta = el("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

function inviteLink() {
  return makeInviteLink(state.chat);
}

function updateLinkInput() {
  linkInput.value = makeInviteLink(state.pendingInviteChat || null);
}

async function loadConfig() {
  let timer = null;
  try {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    if (ctrl) timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 2000);
    const res = await fetch("/api/config", ctrl ? { signal: ctrl.signal } : undefined);
    if (res.ok) {
      const cfg = await res.json();
      state.config = {
        lan: Array.isArray(cfg.lan) ? cfg.lan.filter((u) => typeof u === "string") : [],
        publicUrl: typeof cfg.publicUrl === "string" ? cfg.publicUrl : null,
      };
    }
  } catch (_) {
  } finally {
    if (timer) clearTimeout(timer);
  }
  const options = [];
  if (state.config.publicUrl) options.push(state.config.publicUrl);
  for (const u of state.config.lan) {
    if (u && !options.includes(u)) options.push(u);
  }
  if (!options.length) options.push(location.origin);
  let base;
  if (state.config.publicUrl) base = state.config.publicUrl;
  else if (!/^(127\.|localhost$|\[::1\])/.test(location.hostname)) base = location.origin;
  else base = options[0];
  state.baseUrl = String(base).replace(/\/+$/, "");

  baseUrlSelect.innerHTML = "";
  if (!options.includes(state.baseUrl)) options.push(state.baseUrl);
  for (const u of options) {
    const o = el("option", "", u);
    o.value = u;
    baseUrlSelect.appendChild(o);
  }
  baseUrlSelect.value = state.baseUrl;
  baseUrlRow.classList.toggle("hidden", options.length <= 1);
  updateLinkInput();
}

// ---------- поле ввода: высота, контекст ответа/правки ----------
function autoGrow() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 140) + "px";
}

function updateComposerContext() {
  if (state.editingId) {
    const rec = state.messages.get(state.editingId);
    contextIcon.textContent = "✏️";
    contextTitle.textContent = "Редактирование сообщения";
    contextPreview.textContent = rec ? rec.text : "";
    composerContext.classList.remove("hidden");
  } else if (state.replyTo) {
    const rec = state.messages.get(state.replyTo);
    contextIcon.textContent = "↩";
    contextTitle.textContent = rec ? "Ответ: " + authorLabel(rec) : "Ответ";
    contextPreview.textContent = replyPreviewText(rec);
    composerContext.classList.remove("hidden");
  } else {
    composerContext.classList.add("hidden");
  }
}

function startReply(id) {
  const rec = state.messages.get(id);
  if (!rec || rec.deleted) return;
  if (state.editingId) cancelEdit();
  state.replyTo = id;
  updateComposerContext();
  input.focus();
}

function clearReply() {
  state.replyTo = null;
  updateComposerContext();
}

function startEdit(id) {
  const rec = state.messages.get(id);
  if (!rec || !rec.mine || rec.deleted || rec.kind !== "text") return;
  clearReply();
  state.editingId = id;
  input.value = rec.text || "";
  autoGrow();
  updateComposerContext();
  updateComposerAction();
  input.focus();
  try { input.setSelectionRange(input.value.length, input.value.length); } catch (_) {}
}

function cancelEdit() {
  if (!state.editingId) return;
  state.editingId = null;
  input.value = "";
  autoGrow();
  updateComposerContext();
  updateComposerAction();
}

// ---------- реакции и действия ----------
let reactionPopup = null;

function closeReactionPicker() {
  if (reactionPopup) {
    reactionPopup.remove();
    reactionPopup = null;
  }
}

function openReactionPicker(id, anchor) {
  closeReactionPicker();
  const pop = el("div", "emoji-popup reaction-popup");
  for (const emoji of QUICK_REACTIONS) {
    const b = el("button", "", emoji);
    b.type = "button";
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      closeReactionPicker();
      toggleReaction(id, emoji);
    });
    pop.appendChild(b);
  }
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth || 320;
  const h = pop.offsetHeight || 48;
  const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
  let top = r.top - h - 8;
  if (top < 8) top = r.bottom + 8;
  pop.style.left = Math.max(8, left) + "px";
  pop.style.top = top + "px";
  reactionPopup = pop;
}

function toggleReaction(id, emoji) {
  const rec = state.messages.get(id);
  if (!rec || rec.deleted || !emoji) return;
  normalizeReactions(rec);
  const arr = rec.reactions[emoji] || [];
  const idx = arr.indexOf(state.uid);
  const next = idx < 0;
  if (next) arr.push(state.uid);
  else arr.splice(idx, 1);
  if (arr.length) rec.reactions[emoji] = arr;
  else delete rec.reactions[emoji];
  persistMsg(rec);
  replaceMessageNode(rec, { keepScroll: true });
  sendEnvelope({ t: "react", id, emoji, on: next }, false).catch(() => toast("Не удалось отправить реакцию"));
}

function downloadAttachment(id) {
  const url = state.objectUrls.get(id);
  const rec = state.messages.get(id);
  if (!url || !rec || !rec.file) return;
  const a = el("a");
  a.href = url;
  a.download = rec.file.name || "file";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function applyDelete(rec) {
  rec.deleted = true;
  rec.text = "";
  rec.reactions = {};
  rec.editedTs = 0;
  if (rec.kind === "file" && rec.file) {
    if (state.objectUrls.has(rec.id)) {
      try { URL.revokeObjectURL(state.objectUrls.get(rec.id)); } catch (_) {}
    }
    state.objectUrls.delete(rec.id);
    state.blobs.delete(rec.id);
    state.receiving.delete(rec.id);
    dbDelete("files", rec.id).catch(() => {});
  }
  if (state.replyTo === rec.id) clearReply();
  if (state.editingId === rec.id) cancelEdit();
  if (state.replyTo) updateComposerContext();
  persistMsg(rec);
  replaceMessageNode(rec, { keepScroll: true });
  // цитаты, ссылающиеся на удалённое сообщение, тоже обновляем
  for (const other of state.messages.values()) {
    if (other.id !== rec.id && other.replyTo === rec.id) replaceMessageNode(other, { keepScroll: true });
  }
  if (state.chat) updateActiveChatSummary();
}

async function deleteMessage(id) {
  const rec = state.messages.get(id);
  if (!rec || !rec.mine || rec.deleted) return;
  if (!confirm("Удалить сообщение у всех участников?")) return;
  applyDelete(rec);
  try {
    await sendEnvelope({ t: "del", id }, false);
  } catch (_) {
    toast("Удалено локально, но остальные не получили команду");
  }
}

function scrollToMessage(id) {
  const node = state.dom.get(id);
  if (!node) return;
  if (node.classList.contains("search-hidden")) {
    searchInput.value = "";
    state.searchQuery = "";
    applySearchFilter();
  }
  node.scrollIntoView({ block: "center", behavior: "smooth" });
  node.classList.remove("flash");
  void node.offsetWidth;
  node.classList.add("flash");
  setTimeout(() => node.classList.remove("flash"), 1300);
}

function handleAction(action, id, btn) {
  const rec = state.messages.get(id);
  if (!rec) return;
  switch (action) {
    case "reply": startReply(id); break;
    case "react": openReactionPicker(id, btn); break;
    case "edit": startEdit(id); break;
    case "delete": deleteMessage(id); break;
    case "copy":
      copyToClipboard(rec.text || "").then((ok) => toast(ok ? "Текст скопирован" : "Не удалось скопировать"));
      break;
    case "download": downloadAttachment(id); break;
    default: break;
  }
}

// ---------- прочтение, «печатает…», присутствие ----------
const pendingReadIds = new Set();
let readTimer = null;

function queueRead(ids) {
  if (!ids || !ids.length) return;
  for (const id of ids) pendingReadIds.add(id);
  if (readTimer) return;
  readTimer = setTimeout(() => {
    readTimer = null;
    const list = [...pendingReadIds];
    pendingReadIds.clear();
    if (!list.length) return;
    sendEnvelope({ t: "read", ids: list }, false).catch(() => {});
  }, 250);
}

function maybeMarkRead(id) {
  if (document.visibilityState === "visible") queueRead([id]);
  else state.unreadIncoming.add(id);
}

function flushUnreadReads() {
  if (state.unreadIncoming.size) {
    queueRead([...state.unreadIncoming]);
    state.unreadIncoming.clear();
  }
  if (state.unread) {
    state.unread = 0;
    updateTitle();
    updateScrollBtn();
  }
}

function notifyTyping() {
  if (!state.channel || !state.ready) return;
  if (!state.typingSent) {
    state.typingSent = true;
    sendEnvelope({ t: "typing", on: true }, true).catch(() => {});
  }
  clearTimeout(state.typingResetTimer);
  state.typingResetTimer = setTimeout(() => {
    if (!state.typingSent) return;
    state.typingSent = false;
    sendEnvelope({ t: "typing", on: false }, true).catch(() => {});
  }, 2200);
}

function stopTyping() {
  clearTimeout(state.typingResetTimer);
  if (state.typingSent) {
    state.typingSent = false;
    sendEnvelope({ t: "typing", on: false }, true).catch(() => {});
  }
}

function showPartnerTyping(name) {
  state.partnerTyping = true;
  state.partnerTypingName = String(name || "");
  clearTimeout(state.partnerTypingTimer);
  state.partnerTypingTimer = setTimeout(() => {
    state.partnerTyping = false;
    state.partnerTypingName = "";
    updatePresenceText();
  }, 5000);
  updatePresenceText();
}

function hidePartnerTyping() {
  state.partnerTyping = false;
  state.partnerTypingName = "";
  clearTimeout(state.partnerTypingTimer);
  updatePresenceText();
}

function setPresence(text, online, extraClass) {
  presenceEl.textContent = text;
  presenceEl.classList.toggle("online", !!online);
  presenceEl.classList.toggle("typing", extraClass === "typing");
}

function updatePresenceText() {
  const isGroup = !!(state.chat && state.chat.type === "group");
  if (state.partnerTyping) {
    const text = isGroup && state.partnerTypingName ? state.partnerTypingName + " печатает…" : "печатает…";
    setPresence(text, true, "typing");
    return;
  }
  if (!state.presenceKnown) {
    setPresence("подключение…", false);
    return;
  }
  if (isGroup) {
    if (state.partnerOnline) setPresence("в сети: " + (state.presenceCount || 2), true);
    else setPresence("только вы в сети", false);
    return;
  }
  if (state.partnerOnline) {
    setPresence("в сети", true);
    return;
  }
  if (state.lastPartnerSeen) {
    setPresence("не в сети · был(а) в " + fmtTime(state.lastPartnerSeen), false);
    return;
  }
  setPresence("не в сети", false);
}

function onPresence(count) {
  const online = count >= 2;
  state.presenceKnown = true;
  state.presenceCount = Number(count) || 0;
  if (!online && state.partnerOnline) {
    state.lastPartnerSeen = Date.now();
    hidePartnerTyping();
  }
  state.partnerOnline = online;
  updatePresenceText();
}

// ---------- уведомления и звук ----------
let audioCtx = null;

function playBeep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = "sine";
    o.frequency.value = 880;
    const t0 = audioCtx.currentTime;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.04, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
    o.connect(g);
    g.connect(audioCtx.destination);
    o.start(t0);
    o.stop(t0 + 0.2);
  } catch (_) {}
}

function incomingPreview(rec) {
  let body;
  if (rec.deleted) body = "Сообщение удалено";
  else if (rec.kind === "file" && rec.file) {
    if (rec.file.voice) body = "🎤 Голосовое сообщение";
    else if ((rec.file.mime || "").startsWith("image/")) body = "🖼 Фото: " + (rec.file.name || "");
    else body = "📎 Файл: " + (rec.file.name || "");
  } else {
    const t = rec.text || "";
    body = t.length > 140 ? t.slice(0, 140) + "…" : t;
  }
  if (state.chat && state.chat.type === "group" && !rec.mine && rec.authorName) body = rec.authorName + ": " + body;
  return body;
}

function notifyIncoming(rec, force) {
  if (rec.mine) return;
  if (rec.kind === "file" && rec.file && !rec.file.ready && !force) return;
  playBeep();
  if (document.visibilityState !== "hidden") return;
  if (!state.notifyEnabled || !("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const n = new Notification(state.chat ? chatDisplayName(state.chat) : "seqrChat", { body: incomingPreview(rec), tag: rec.id || "seqrchat" });
    n.onclick = () => {
      try { window.focus(); } catch (_) {}
      n.close();
    };
  } catch (_) {}
}

function updateNotifyMenu() {
  const supported = "Notification" in window;
  menuNotify.disabled = !supported;
  if (!supported) {
    menuNotify.textContent = "🔔 Уведомления недоступны";
    return;
  }
  const granted = Notification.permission === "granted";
  menuNotify.textContent = state.notifyEnabled && granted ? "🔔 Уведомления включены" : "🔔 Включить уведомления";
}

async function enableNotifications() {
  if (!("Notification" in window)) {
    toast("Браузер не поддерживает уведомления");
    return;
  }
  if (Notification.permission === "granted") {
    state.notifyEnabled = true;
    toast("Уведомления включены");
    updateNotifyMenu();
    return;
  }
  if (Notification.permission === "denied") {
    toast("Уведомления запрещены в настройках браузера");
    return;
  }
  try {
    const p = await Notification.requestPermission();
    state.notifyEnabled = p === "granted";
    toast(state.notifyEnabled ? "Уведомления включены" : "Уведомления не разрешены");
  } catch (_) {
    toast("Не удалось запросить разрешение");
  }
  updateNotifyMenu();
}

// ---------- файлы: отправка ----------
async function uploadFileRecord(rec, blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunks = Math.ceil(bytes.length / CHUNK_BYTES);
  rec.file.chunks = chunks;
  rec.file.size = bytes.length;
  rec.file.ready = true;
  rec.progress = 0;
  rec.status = "sending";
  persistMsg(rec);
  const meta = {
    t: "file", id: rec.id, ts: rec.ts,
    name: rec.file.name, mime: rec.file.mime, size: bytes.length,
    chunks, voice: !!rec.file.voice, duration: rec.file.duration || 0,
  };
  if (rec.replyTo) meta.replyTo = rec.replyTo;
  await sendEnvelope(meta, false);

  for (let i = 0; i < chunks; i++) {
    if (rec.deleted) throw new Error("deleted");
    const part = bytes.subarray(i * CHUNK_BYTES, Math.min(bytes.length, (i + 1) * CHUNK_BYTES));
    await sendEnvelope({ t: "chunk", id: rec.id, i, d: b64url.encode(part) }, false);
    rec.progress = (i + 1) / chunks;
    if (i % 4 === 0 || i === chunks - 1) {
      persistMsg(rec);
      if (!rec.deleted) replaceMessageNode(rec, { keepScroll: true });
    }
  }
  rec.progress = 1;
  rec.status = "sent";
  persistMsg(rec);
  if (!rec.deleted) replaceMessageNode(rec, { keepScroll: true });
}

async function sendFile(file, isVoice) {
  if (!state.ready) return;
  if (!file || !file.size) {
    toast("Файл пустой — нечего отправлять");
    return;
  }
  if (file.size > MAX_FILE_BYTES) {
    toast("Файл больше 15 МБ не поддерживается (" + fmtSize(file.size) + ")");
    return;
  }
  const id = randomId();
  const ts = Date.now();
  const rec = {
    id, chat: state.channel, ts, mine: true, kind: "file", text: "",
    authorId: state.uid, authorName: state.myName || "",
    replyTo: state.replyTo, editedTs: 0, deleted: false, reactions: {}, status: "sending",
    file: {
      name: file.name || (isVoice ? "voice.webm" : "file.bin"),
      mime: file.type || (isVoice ? "audio/webm" : "application/octet-stream"),
      size: file.size, chunks: 0, voice: !!isVoice,
      duration: isVoice ? state.voiceDuration || 0 : 0, ready: true,
    },
    progress: 0,
  };
  clearReply();
  state.messages.set(id, rec);
  state.blobs.set(id, file);
  state.objectUrls.set(id, URL.createObjectURL(file));
  persistMsg(rec);
  try {
    await dbPut("files", { id, chat: state.channel, blob: file });
  } catch (e) {
    console.warn("Не удалось сохранить файл в IndexedDB", e);
  }
  insertMessageNode(rec, { fromOther: false });
  state.uploading = (state.uploading || 0) + 1;
  try {
    await uploadFileRecord(rec, file);
  } catch (err) {
    if (!rec.deleted) {
      rec.status = "failed";
      persistMsg(rec);
      replaceMessageNode(rec, { keepScroll: true });
      toast("Не удалось отправить файл");
    }
  } finally {
    state.uploading = Math.max(0, (state.uploading || 1) - 1);
  }
}

async function sendFiles(list) {
  const arr = Array.from(list || []);
  for (const f of arr) {
    if (!state.ready) break;
    await sendFile(f, false);
  }
}

// ---------- файлы: приём ----------
function ensureReceiving(rec) {
  let entry = state.receiving.get(rec.id);
  if (entry) return entry;
  const total = Math.max(1, rec.file.chunks || 1);
  entry = { chunks: new Array(total), have: 0, bytes: 0, timer: null };
  state.receiving.set(rec.id, entry);
  return entry;
}

function handleFileMeta(env) {
  if (typeof env.id !== "string" || !env.id) return;
  const existing = state.messages.get(env.id);
  if (existing) {
    if (existing.kind === "file" && existing.file && !existing.file.ready) {
      ensureReceiving(existing);
    }
    return;
  }
  const chunks = Math.max(1, Number(env.chunks) | 0);
  const mine = !!(env.u && env.u === state.uid);
  const rec = {
    id: env.id, chat: state.channel, ts: Number(env.ts) || Date.now(), mine, kind: "file", text: "",
    authorId: env.u || null, authorName: String(env.uname || ""),
    replyTo: env.replyTo || null, editedTs: 0, deleted: false, reactions: {}, status: "sent",
    file: {
      name: String(env.name || "файл"),
      mime: String(env.mime || "application/octet-stream"),
      size: Number(env.size) || 0,
      chunks, voice: !!env.voice, duration: Number(env.duration) || 0,
      ready: false, missing: false,
    },
    progress: 0,
  };
  state.messages.set(rec.id, rec);
  persistMsg(rec);
  ensureReceiving(rec);
  insertMessageNode(rec, { fromOther: !mine });
  notifyIncoming(rec, false);
}

function handleChunk(env) {
  const rec = state.messages.get(env.id);
  if (!rec || rec.kind !== "file" || !rec.file || rec.deleted || rec.file.ready) return;
  const entry = ensureReceiving(rec);
  const idx = Number(env.i) | 0;
  if (idx < 0 || idx >= rec.file.chunks) return;
  if (entry.chunks[idx] !== undefined) return;
  let part;
  try {
    part = b64url.decode(String(env.d || ""));
  } catch (_) {
    return;
  }
  if (!part.length) return;
  entry.chunks[idx] = part;
  entry.have++;
  entry.bytes += part.length;
  rec.file.missing = false;
  rec.progress = entry.have / rec.file.chunks;

  if (entry.have >= rec.file.chunks) {
    completeIncomingFile(rec, entry);
    return;
  }
  if (entry.have % 4 === 0 || rec.file.chunks <= 8) {
    persistMsg(rec);
    replaceMessageNode(rec, { keepScroll: true });
  }
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    if (state.receiving.get(rec.id) === entry && !rec.file.ready) {
      entry.timer = null;
      rec.file.missing = true;
      persistMsg(rec);
      replaceMessageNode(rec, { keepScroll: true });
    }
  }, 15000);
}

async function completeIncomingFile(rec, entry) {
  if (entry.timer) clearTimeout(entry.timer);
  state.receiving.delete(rec.id);
  try {
    let total = 0;
    for (let i = 0; i < rec.file.chunks; i++) {
      if (!entry.chunks[i]) throw new Error("missing chunk");
      total += entry.chunks[i].length;
    }
    const data = new Uint8Array(total);
    let off = 0;
    for (const c of entry.chunks) {
      data.set(c, off);
      off += c.length;
    }
    const blob = new Blob([data], { type: rec.file.mime || "application/octet-stream" });
    state.blobs.set(rec.id, blob);
    state.objectUrls.set(rec.id, URL.createObjectURL(blob));
    rec.file.ready = true;
    rec.file.missing = false;
    rec.progress = 1;
    rec.file.size = data.length;
    try {
      await dbPut("files", { id: rec.id, chat: state.channel, blob });
    } catch (e) {
      console.warn("Не удалось сохранить полученный файл", e);
    }
    persistMsg(rec);
    replaceMessageNode(rec, { keepScroll: true });
    if (!rec.mine) {
      maybeMarkRead(rec.id);
      notifyIncoming(rec, true);
    }
  } catch (_) {
    rec.file.missing = true;
    persistMsg(rec);
    replaceMessageNode(rec, { keepScroll: true });
  }
}

// ---------- приём событий ----------
function incomingText(env) {
  if (typeof env.id !== "string" || !env.id) return;
  if (state.messages.has(env.id)) return;
  const mine = !!(env.u && env.u === state.uid);
  const rec = {
    id: env.id, chat: state.channel, ts: Number(env.ts) || Date.now(), mine, kind: "text",
    text: String(env.text || ""), authorId: env.u || null, authorName: String(env.uname || ""),
    replyTo: env.replyTo || null, editedTs: 0, deleted: false,
    reactions: {}, status: "sent",
  };
  state.messages.set(rec.id, rec);
  persistMsg(rec);
  insertMessageNode(rec, { fromOther: !mine });
  if (!mine) {
    maybeMarkRead(rec.id);
    notifyIncoming(rec, false);
  }
}

async function processEnvelope(env) {
  switch (env && env.t) {
    case "msg": {
      incomingText(env);
      return;
    }
    case "edit": {
      const rec = state.messages.get(env.id);
      if (!rec || rec.deleted || rec.kind !== "text") return;
      if (env.u && rec.authorId && env.u !== rec.authorId) return;
      const text = String(env.text || "");
      if (!text) return;
      rec.text = text;
      rec.editedTs = Number(env.ts) || Date.now();
      persistMsg(rec);
      replaceMessageNode(rec, { keepScroll: true });
      if (state.chat) updateActiveChatSummary();
      return;
    }
    case "del": {
      const rec = state.messages.get(env.id);
      if (!rec || rec.deleted) return;
      if (env.u && rec.authorId && env.u !== rec.authorId) return;
      applyDelete(rec);
      return;
    }
    case "react": {
      const rec = state.messages.get(env.id);
      if (!rec || rec.deleted || !env.emoji) return;
      normalizeReactions(rec);
      const emoji = String(env.emoji).slice(0, 16);
      const actorId = env.u || "__other__";
      let arr = rec.reactions[emoji] || [];
      if (env.on) {
        if (!arr.includes(actorId)) arr.push(actorId);
      } else {
        arr = arr.filter((x) => x !== actorId);
      }
      if (arr.length) rec.reactions[emoji] = arr;
      else delete rec.reactions[emoji];
      persistMsg(rec);
      replaceMessageNode(rec, { keepScroll: true });
      return;
    }
    case "typing": {
      if (env.on) showPartnerTyping(env.uname || "");
      else hidePartnerTyping();
      return;
    }
    case "read": {
      if (!Array.isArray(env.ids)) return;
      for (const id of env.ids) {
        const rec = state.messages.get(id);
        if (rec && rec.mine && rec.status !== "read") {
          rec.status = "read";
          persistMsg(rec);
          updateTicks(rec);
        }
      }
      return;
    }
    case "file": {
      handleFileMeta(env);
      return;
    }
    case "chunk": {
      handleChunk(env);
      return;
    }
    default:
      return;
  }
}

async function handleRelayMessage(ev) {
  const epoch = state.chatEpoch;
  if (!ev || typeof ev.ct !== "string") return;
  if (typeof ev.id === "string") {
    if (state.seenEventIds.has(ev.id)) return;
    state.seenEventIds.add(ev.id);
  }
  if (state.pendingSelf.has(ev.ct)) {
    state.pendingSelf.delete(ev.ct);
    return;
  }
  let env;
  try {
    env = await decryptEnvelope(ev.ct);
  } catch (_) {
    if (epoch === state.chatEpoch) addSystemMessage("Не удалось расшифровать сообщение (повреждено или другой ключ)");
    return;
  }
  if (epoch !== state.chatEpoch) return;
  if (!env || typeof env !== "object") return;
  if (env.sid === state.sid || state.ownSids.has(env.sid)) return;
  await processEnvelope(env);
}

function connectEvents() {
  if (state.source) state.source.close();
  const epoch = state.chatEpoch;
  state.eventChain = Promise.resolve();
  state.presenceKnown = false;
  updatePresenceText();
  const es = new EventSource("/api/events?c=" + encodeURIComponent(state.channel));
  state.source = es;
  es.onopen = () => {
    if (epoch !== state.chatEpoch) return;
    if (!state.presenceKnown) setPresence("подключено", true);
  };
  es.onerror = () => {
    if (epoch !== state.chatEpoch) return;
    setPresence("переподключение…", false);
  };
  es.onmessage = (e) => {
    if (epoch !== state.chatEpoch) return;
    let ev;
    try { ev = JSON.parse(e.data); } catch (_) { return; }
    if (ev.type === "presence") {
      onPresence(Number(ev.count) || 0);
      return;
    }
    if (ev.type === "msg") {
      state.eventChain = state.eventChain
        .then(() => (epoch === state.chatEpoch ? handleRelayMessage(ev) : null))
        .catch((err) => console.error("Ошибка обработки события:", err));
    }
  };
}

async function loadHistory() {
  try {
    const all = await dbGetAll("messages");
    for (const m of all) {
      if (!m || m.chat !== state.channel) continue;
      normalizeReactions(m);
      if (m.mine && m.status === "sending") m.status = "failed";
      if (m.kind === "file" && m.file) {
        if (m.deleted) {
          // файл удалён — блоб не нужен
        } else if (!m.file.ready) {
          m.file.missing = true;
        } else {
          let f = null;
          try { f = await dbGet("files", m.id); } catch (_) {}
          if (f && f.blob) {
            state.blobs.set(m.id, f.blob);
            state.objectUrls.set(m.id, URL.createObjectURL(f.blob));
          } else {
            m.file.ready = false;
            m.file.missing = true;
          }
        }
      }
      state.messages.set(m.id, m);
    }
  } catch (e) {
    console.warn("loadHistory:", e);
  }
}

// ---------- отправка и правка ----------
async function submitComposer() {
  const text = input.value.trim();
  if (state.editingId) {
    const id = state.editingId;
    const rec = state.messages.get(id);
    if (!text) {
      cancelEdit();
      return;
    }
    cancelEdit();
    if (!rec || rec.deleted || rec.kind !== "text" || rec.text === text) return;
    const oldText = rec.text;
    const oldEdited = rec.editedTs;
    rec.text = text;
    rec.editedTs = Date.now();
    persistMsg(rec);
    replaceMessageNode(rec, { keepScroll: true });
    if (state.chat) updateActiveChatSummary();
    try {
      await sendEnvelope({ t: "edit", id, text, ts: rec.editedTs }, false);
    } catch (_) {
      rec.text = oldText;
      rec.editedTs = oldEdited;
      persistMsg(rec);
      replaceMessageNode(rec, { keepScroll: true });
      toast("Не удалось изменить сообщение");
    }
    return;
  }
  if (!text) return;
  input.value = "";
  autoGrow();
  stopTyping();
  updateComposerAction();

  const replyTo = state.replyTo;
  clearReply();
  const id = randomId();
  const ts = Date.now();
  const rec = {
    id, chat: state.channel, ts, mine: true, kind: "text", text,
    authorId: state.uid, authorName: state.myName || "",
    replyTo, editedTs: 0, deleted: false, reactions: {}, status: "sending",
  };
  state.messages.set(id, rec);
  persistMsg(rec);
  insertMessageNode(rec, { fromOther: false });

  const env = { t: "msg", id, ts, text };
  if (replyTo) env.replyTo = replyTo;
  try {
    await sendEnvelope(env, false);
    rec.status = "sent";
  } catch (_) {
    rec.status = "failed";
    toast("Не удалось отправить сообщение — проверьте соединение");
  }
  persistMsg(rec);
  updateTicks(rec);
}

async function retryMessage(id) {
  const rec = state.messages.get(id);
  if (!rec || !rec.mine || rec.status !== "failed") return;
  rec.status = "sending";
  updateTicks(rec);
  try {
    if (rec.kind === "text") {
      const env = { t: "msg", id: rec.id, ts: rec.ts, text: rec.text };
      if (rec.replyTo) env.replyTo = rec.replyTo;
      await sendEnvelope(env, false);
      rec.status = "sent";
      persistMsg(rec);
      updateTicks(rec);
    } else if (rec.kind === "file" && rec.file) {
      const blob = state.blobs.get(id);
      if (!blob) throw new Error("файл недоступен");
      await uploadFileRecord(rec, blob);
    }
  } catch (_) {
    rec.status = "failed";
    persistMsg(rec);
    updateTicks(rec);
    toast("Снова не удалось отправить");
  }
}

// ---------- экспорт, очистка, меню ----------
function exportChat() {
  const lines = [];
  for (const m of sortedMessages()) {
    const who = m.mine ? "Вы" : (m.authorName || "Собеседник");
    const when = new Date(m.ts).toLocaleString("ru-RU");
    const body = m.deleted
      ? "[сообщение удалено]"
      : m.kind === "file" && m.file
        ? "[файл: " + m.file.name + ", " + fmtSize(m.file.size) + "]"
        : m.text || "";
    lines.push("[" + when + "] " + who + ": " + body);
  }
  if (!lines.length) {
    toast("История пуста — нечего экспортировать");
    return;
  }
  const blob = new Blob([lines.join("\n") + "\n"], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = el("a");
  a.href = url;
  const safeName = (state.chat ? chatDisplayName(state.chat) : "chat").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 40) || "chat";
  a.download = "seqrchat-" + safeName + "-" + new Date().toISOString().slice(0, 10) + ".txt";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast("Чат экспортирован в TXT (незашифрованный файл — храните осторожно)");
}

async function clearHistory() {
  if (!confirm("Очистить историю этого чата на этом устройстве? Остальных участников это не затронет.")) return;
  for (const m of state.messages.values()) {
    if (state.objectUrls.has(m.id)) {
      try { URL.revokeObjectURL(state.objectUrls.get(m.id)); } catch (_) {}
    }
    if (m.kind === "file") dbDelete("files", m.id).catch(() => {});
  }
  state.messages.clear();
  state.blobs.clear();
  state.objectUrls.clear();
  state.receiving.clear();
  state.dom.clear();
  state.replyTo = null;
  state.editingId = null;
  state.unread = 0;
  state.unreadIncoming.clear();
  state.lastPartnerSeen = 0;
  try {
    const all = await dbGetAll("messages");
    for (const m of all) if (m.chat === state.channel) await dbDelete("messages", m.id);
  } catch (_) {}
  try {
    const files = await dbGetAll("files");
    for (const f of files) if (f.chat === state.channel) await dbDelete("files", f.id);
  } catch (_) {}
  updateComposerContext();
  renderAllMessages();
  if (state.chat) {
    state.chat.lastTs = 0;
    state.chat.lastPreview = "";
    state.chat.lastSender = "";
    state.chat.unread = 0;
    saveChatRecord(state.chat);
  }
  updateTitle();
  toast("История на этом устройстве очищена");
}

// ---------- голосовые ----------
function micSupported() {
  return micBtn.dataset.supported === "1";
}

// Кнопка справа: пока поле пустое — микрофон, как только есть текст — отправка (как в Telegram)
function updateComposerAction() {
  const hasText = input.value.trim().length > 0 || !!state.editingId;
  if (hasText || !micSupported()) {
    micBtn.classList.add("hidden");
    sendBtn.classList.remove("hidden");
    sendBtn.disabled = !hasText;
  } else {
    sendBtn.classList.add("hidden");
    sendBtn.disabled = false;
    micBtn.classList.remove("hidden");
  }
}

function setupMic() {
  const can = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  micBtn.dataset.supported = can ? "1" : "0";
  updateComposerAction();
}

async function startRecording() {
  if (state.recording || !state.ready) return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (_) {
    toast("Микрофон недоступен или доступ запрещён");
    return;
  }
  let mime = "";
  for (const t of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]) {
    if (typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(t)) {
      mime = t;
      break;
    }
  }
  let rec;
  try {
    rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    toast("Запись не поддерживается: " + (err && err.message ? err.message : err));
    return;
  }
  const chunks = [];
  const startedTs = Date.now();
  const ctx = { recorder: rec, stream, mime: mime || "audio/webm", startedTs, cancelled: false, chunks };
  state.recording = ctx;
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  };
  rec.onstop = async () => {
    clearInterval(state.recTimer);
    state.recTimer = null;
    stream.getTracks().forEach((t) => t.stop());
    recBar.classList.add("hidden");
    state.recording = null;
    if (ctx.cancelled) return;
    const seconds = (Date.now() - startedTs) / 1000;
    if (seconds < 0.6) {
      toast("Слишком короткая запись");
      return;
    }
    const blob = new Blob(chunks, { type: ctx.mime });
    if (!blob.size) {
      toast("Пустая запись");
      return;
    }
    const ext = ctx.mime.includes("ogg") ? "ogg" : ctx.mime.includes("mp4") ? "m4a" : "webm";
    state.voiceDuration = seconds;
    await sendFile(new File([blob], "voice-" + Date.now() + "." + ext, { type: ctx.mime }), true);
  };
  try {
    rec.start(250);
  } catch (err) {
    state.recording = null;
    stream.getTracks().forEach((t) => t.stop());
    toast("Не удалось начать запись");
    return;
  }
  recBar.classList.remove("hidden");
  recTime.textContent = "0:00";
  state.recTimer = setInterval(() => {
    recTime.textContent = fmtDuration((Date.now() - startedTs) / 1000);
  }, 250);
}

function stopRecording(cancel) {
  const ctx = state.recording;
  if (!ctx) return;
  ctx.cancelled = !!cancel;
  try { ctx.recorder.stop(); } catch (_) {}
}

// ---------- поиск, эмодзи, тема ----------
function openSearch() {
  searchBar.classList.remove("hidden");
  searchInput.focus();
  try { searchInput.select(); } catch (_) {}
}

function closeSearch() {
  searchBar.classList.add("hidden");
  searchInput.value = "";
  state.searchQuery = "";
  applySearchFilter();
}

function insertAtCursor(textarea, text) {
  const start = typeof textarea.selectionStart === "number" ? textarea.selectionStart : textarea.value.length;
  const end = typeof textarea.selectionEnd === "number" ? textarea.selectionEnd : textarea.value.length;
  textarea.value = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  const pos = start + text.length;
  try { textarea.setSelectionRange(pos, pos); } catch (_) {}
  autoGrow();
  notifyTyping();
}

function buildEmojiPanel() {
  for (const emoji of EMOJIS) {
    const b = el("button", "", emoji);
    b.type = "button";
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      insertAtCursor(input, emoji);
      input.focus();
    });
    emojiPanel.appendChild(b);
  }
}

function applyTheme(theme) {
  const t = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  if (menuTheme) {
    menuTheme.textContent = t === "light" ? "☀️ Светлая тема" : "🌙 Тёмная тема";
    menuTheme.title = "Нажмите, чтобы сменить тему";
  }
  try { localStorage.setItem("seqrchat-theme", t); } catch (_) {}
}

function setupTheme() {
  let t = "dark";
  try { t = localStorage.getItem("seqrchat-theme") || "dark"; } catch (_) {}
  applyTheme(t);
}

// ---------- состояние экранов и список чатов ----------
function showSetupError(message) {
  setupError.textContent = message || "";
  setupError.classList.toggle("hidden", !message);
}

function showCreateGroupError(message) {
  createGroupError.textContent = message || "";
  createGroupError.classList.toggle("hidden", !message);
}

function showJoinError(message) {
  joinError.textContent = message || "";
  joinError.classList.toggle("hidden", !message);
}

function updateActiveChatSummary() {
  if (!state.chat) return;
  const list = sortedMessages();
  const last = list[list.length - 1];
  if (!last) {
    state.chat.lastTs = 0;
    state.chat.lastPreview = "";
    state.chat.lastSender = "";
  } else {
    let preview;
    if (last.deleted) preview = "Сообщение удалено";
    else if (last.kind === "file" && last.file) {
      preview = last.file.voice ? "🎤 Голосовое сообщение"
        : (last.file.mime || "").startsWith("image/") ? "🖼 Фото"
          : "📎 " + (last.file.name || "файл");
    } else preview = last.text || "";
    if (preview.length > 140) preview = preview.slice(0, 140) + "…";
    const sender = last.mine ? "Вы" : (last.authorName || (state.chat.type === "group" ? "Участник" : "Собеседник"));
    state.chat.lastTs = last.ts || 0;
    state.chat.lastPreview = preview;
    state.chat.lastSender = sender;
  }
  saveChatRecord(state.chat);
}

function saveActiveChatMeta() {
  if (!state.chat) return;
  state.chat.unread = state.unread || 0;
  updateActiveChatSummary();
}

function closeActiveChat() {
  if (state.source) {
    try { state.source.close(); } catch (_) {}
    state.source = null;
  }
  state.chatEpoch = (state.chatEpoch || 0) + 1;
  clearTimeout(state.typingResetTimer);
  clearTimeout(state.partnerTypingTimer);
  if (readTimer) {
    clearTimeout(readTimer);
    readTimer = null;
  }
  pendingReadIds.clear();
  if (state.recording) stopRecording(true);
  for (const url of state.objectUrls.values()) {
    try { URL.revokeObjectURL(url); } catch (_) {}
  }
  for (const entry of state.receiving.values()) {
    if (entry && entry.timer) clearTimeout(entry.timer);
  }
  state.messages.clear();
  state.dom.clear();
  state.blobs.clear();
  state.objectUrls.clear();
  state.receiving.clear();
  state.seenEventIds.clear();
  state.pendingSelf.clear();
  state.unreadIncoming.clear();
  state.replyTo = null;
  state.editingId = null;
  state.searchQuery = "";
  state.partnerOnline = false;
  state.partnerTyping = false;
  state.partnerTypingName = "";
  state.presenceKnown = false;
  state.presenceCount = 0;
  state.lastPartnerSeen = 0;
  state.unread = 0;
  state.typingSent = false;
  state.uploading = 0;
  state.myName = "";
  state.chat = null;
  state.keyBytes = null;
  state.keyB64 = null;
  state.channel = null;
  state.ready = false;
  messagesEl.innerHTML = "";
  searchInput.value = "";
  searchBar.classList.add("hidden");
  searchInfo.textContent = "";
  composerContext.classList.add("hidden");
  updateTitle();
}

function updateChatHeader() {
  if (!state.chat) return;
  const name = chatDisplayName(state.chat);
  chatTitleEl.textContent = name;
  avatarEl.textContent = initialsOf(name);
  avatarEl.style.background = "linear-gradient(135deg, " + colorForString(state.chat.channel || name) + ", #2b5278)";
  chatTypeBadge.classList.toggle("hidden", state.chat.type !== "group");
  updateTitle();
}

function resetHomeForms() {
  createKeyBtn.disabled = false;
  createKeyBtn.textContent = "👤 Чат для двоих";
  linkBox.classList.add("hidden");
  createGroupBox.classList.add("hidden");
  state.pendingInviteChat = null;
  showCreateGroupError("");
  showSetupError("");
  joinLinkInput.value = "";
  linkInput.value = "";
  updateLinkInput();
}

function renderChatList() {
  chatListEl.innerHTML = "";
  const list = [...state.chats].sort((a, b) => (b.lastTs || b.createdAt || 0) - (a.lastTs || a.createdAt || 0));
  homeEmpty.classList.toggle("hidden", list.length > 0);
  for (const chat of list) {
    const item = el("button", "chat-item");
    item.type = "button";
    const name = chatDisplayName(chat);
    const av = el("div", "avatar chat-avatar", initialsOf(name));
    av.style.background = "linear-gradient(135deg, " + colorForString(chat.channel || name) + ", #2b5278)";
    const info = el("div", "chat-item-info");
    const nameRow = el("div", "chat-item-name-row");
    nameRow.appendChild(el("span", "chat-item-name", name));
    if (chat.type === "group") nameRow.appendChild(el("span", "chat-type-tag", "группа"));
    info.appendChild(nameRow);
    const preview = chat.lastPreview
      ? ((chat.lastSender ? chat.lastSender + ": " : "") + chat.lastPreview)
      : "Нет сообщений";
    info.appendChild(el("div", "chat-item-preview", preview));
    const meta = el("div", "chat-item-meta");
    if (chat.lastTs) meta.appendChild(el("span", "chat-item-time", fmtListTime(chat.lastTs)));
    if (chat.unread > 0) meta.appendChild(el("span", "unread-badge", String(Math.min(99, chat.unread))));
    item.append(av, info, meta);
    item.addEventListener("click", () => { openChatFromList(chat); });
    chatListEl.appendChild(item);
  }
}

function showHome(message) {
  closeActiveChat();
  history.replaceState(null, "", location.pathname);
  chatEl.classList.add("hidden");
  joinEl.classList.add("hidden");
  setupEl.classList.remove("hidden");
  resetHomeForms();
  renderChatList();
  showSetupError(message || "");
}

function showJoinScreen(chat) {
  closeActiveChat();
  state.pendingJoinChat = chat;
  history.replaceState(null, "", buildHashForChat(chat));
  chatEl.classList.add("hidden");
  setupEl.classList.add("hidden");
  joinEl.classList.remove("hidden");
  joinTitle.textContent = chat.type === "group" ? "Присоединиться к группе" : "Войти в чат";
  joinSub.textContent = chat.type === "group"
    ? "Группа «" + chatDisplayName(chat) + "». Введите имя, которое будут видеть остальные участники."
    : "Введите имя для чата.";
  let lastName = chat.myName || "";
  if (!lastName) {
    try { lastName = localStorage.getItem("seqrchat-profile-name") || ""; } catch (_) {}
  }
  joinNameInput.value = lastName;
  showJoinError("");
  setTimeout(() => { try { joinNameInput.focus(); } catch (_) {} }, 50);
}

async function activateChat(chat) {
  closeActiveChat();
  state.chat = chat;
  state.keyB64 = chat.keyB64;
  state.keyBytes = b64url.decode(chat.keyB64);
  state.channel = chat.channel || b64url.encode(await SC.sha256(state.keyBytes));
  chat.channel = state.channel;
  state.myName = chat.myName || "";
  chat.unread = 0;
  saveChatRecord(chat);
  history.replaceState(null, "", buildHashForChat(chat));
  await showChat();
}

async function openChatFromList(chat) {
  const rec = findChatRecord(chat.channel) || chat;
  if (rec.type === "group" && !rec.myName) {
    showJoinScreen(rec);
    return;
  }
  await activateChat(rec);
}

async function handleInviteFragment(frag) {
  let raw;
  try {
    raw = b64url.decode(frag.keyB64);
    if (raw.length !== 32) throw new Error("bad key");
  } catch (_) {
    showHome("Некорректная ссылка: неверный ключ.");
    return;
  }
  const channel = b64url.encode(await SC.sha256(raw));
  let chat = findChatRecord(channel);
  const linkType = frag.group ? "group" : "direct";
  const linkName = (frag.name || "").trim();
  if (!chat) {
    chat = {
      channel, keyB64: frag.keyB64,
      name: linkName || (linkType === "group" ? "Групповой чат" : "Чат для двоих"),
      type: linkType, myName: "", createdAt: Date.now(),
      lastTs: 0, lastPreview: "", lastSender: "", unread: 0,
    };
    state.chats.push(chat);
    saveChatRecord(chat);
  } else {
    let changed = false;
    if (linkType === "group" && chat.type !== "group") { chat.type = "group"; changed = true; }
    if (frag.group && linkName && chat.name !== linkName) { chat.name = linkName; changed = true; }
    if (changed) saveChatRecord(chat);
  }
  history.replaceState(null, "", buildHashForChat(chat));
  if (chat.type === "group" && !chat.myName) {
    showJoinScreen(chat);
    return;
  }
  await activateChat(chat);
}

function showInviteLink(chat) {
  state.pendingInviteChat = chat;
  updateLinkInput();
  const isLocal = /^https?:\/\/(127\.|localhost|\[::1\])/i.test(state.baseUrl);
  linkHint.textContent = isLocal
    ? "Внимание: ссылка ведёт на этот компьютер (сервер слушает только localhost). Запустите сервер с --host 0.0.0.0 или укажите --public-url, чтобы другие участники смогли открыть ссылку."
    : "Отправьте ссылку участникам" + (chat.type === "group" ? " группы" : "") + ". Она содержит ключ шифрования — не передавайте её посторонним.";
  linkHint.classList.toggle("warn", isLocal);
  linkBox.classList.remove("hidden");
  try { linkBox.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch (_) {}
}

function parseInviteInput(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  const hi = s.indexOf("#");
  const fragStr = hi >= 0 ? s.slice(hi + 1) : (s.startsWith("k=") ? s : "");
  if (!fragStr) return null;
  return parseFragmentString(fragStr);
}

async function showChat() {
  if (!state.chat || !state.keyBytes) return;
  setupEl.classList.add("hidden");
  joinEl.classList.add("hidden");
  linkBox.classList.add("hidden");
  chatEl.classList.remove("hidden");
  state.ready = true;
  updateChatHeader();
  await loadHistory();
  renderAllMessages();
  updateActiveChatSummary();
  connectEvents();
  updatePresenceText();
  autoGrow();
  updateComposerAction();
  try { input.focus(); } catch (_) {}
}

// ---------- обработчики UI ----------
messagesEl.addEventListener("scroll", () => {
  updateScrollBtn();
  if (isNearBottom() && state.unread > 0) {
    state.unread = 0;
    updateTitle();
    updateScrollBtn();
  }
});

scrollBottomEl.addEventListener("click", () => {
  state.unread = 0;
  updateTitle();
  scrollToBottom(true);
  updateScrollBtn();
});

messagesEl.addEventListener("click", (e) => {
  const msgNode = e.target.closest(".msg");
  const actionBtn = e.target.closest(".msg-actions button");
  if (actionBtn && msgNode) {
    e.stopPropagation();
    handleAction(actionBtn.dataset.action, msgNode.dataset.id, actionBtn);
    return;
  }
  const reactionBtn = e.target.closest(".reaction");
  if (reactionBtn && msgNode) {
    e.stopPropagation();
    toggleReaction(msgNode.dataset.id, reactionBtn.dataset.emoji);
    return;
  }
  const quote = e.target.closest(".reply-quote");
  if (quote) {
    scrollToMessage(quote.dataset.goto);
    return;
  }
  if (e.target.closest(".ticks.failed") && msgNode) {
    e.stopPropagation();
    retryMessage(msgNode.dataset.id);
    return;
  }
  if (msgNode && !e.target.closest("a, audio, img")) {
    msgNode.classList.toggle("active");
  }
});

document.addEventListener("click", (e) => {
  if (!menuEl.classList.contains("hidden") && !menuEl.contains(e.target) && e.target !== menuBtn) {
    menuEl.classList.add("hidden");
  }
  if (reactionPopup && !reactionPopup.contains(e.target)) closeReactionPicker();
  if (!emojiPanel.classList.contains("hidden") && !emojiPanel.contains(e.target) && e.target !== emojiBtn) {
    emojiPanel.classList.add("hidden");
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") flushUnreadReads();
});
window.addEventListener("focus", flushUnreadReads);

form.addEventListener("submit", (e) => {
  e.preventDefault();
  submitComposer();
});

input.addEventListener("input", () => {
  autoGrow();
  updateComposerAction();
  if (input.value.trim()) notifyTyping();
  else stopTyping();
});

input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    submitComposer();
    return;
  }
  if (e.key === "Escape") {
    if (state.editingId) cancelEdit();
    else if (state.replyTo) clearReply();
    else if (!emojiPanel.classList.contains("hidden")) emojiPanel.classList.add("hidden");
  }
});

input.addEventListener("paste", (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  const files = [];
  for (const it of items) {
    if (it.kind === "file") {
      const f = it.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    sendFiles(files);
  }
});

attachBtn.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  if (fileInput.files && fileInput.files.length) {
    const files = Array.from(fileInput.files);
    fileInput.value = "";
    sendFiles(files);
  }
});

emojiBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (!state.editingId && !state.replyTo && !state.ready) return;
  emojiPanel.classList.toggle("hidden");
});

contextCancel.addEventListener("click", () => {
  if (state.editingId) cancelEdit();
  else clearReply();
});

micBtn.addEventListener("click", () => {
  if (state.recording) stopRecording(false);
  else startRecording();
});
recCancel.addEventListener("click", () => stopRecording(true));
recStop.addEventListener("click", () => stopRecording(false));

// drag & drop файлов
let dragDepth = 0;
function hasFiles(e) {
  return !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files"));
}
chatEl.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  dropOverlay.classList.remove("hidden");
});
chatEl.addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
});
chatEl.addEventListener("dragleave", (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropOverlay.classList.add("hidden");
});
chatEl.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.classList.add("hidden");
  if (e.dataTransfer.files && e.dataTransfer.files.length) sendFiles(e.dataTransfer.files);
});

// меню и верхняя панель
menuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  updateNotifyMenu();
  menuEl.classList.toggle("hidden");
});

menuCopyLink.addEventListener("click", async () => {
  menuEl.classList.add("hidden");
  const ok = await copyToClipboard(inviteLink());
  toast(ok ? "Ссылка скопирована" : "Не удалось скопировать ссылку");
});

menuNotify.addEventListener("click", () => {
  menuEl.classList.add("hidden");
  enableNotifications();
});

menuExport.addEventListener("click", () => {
  menuEl.classList.add("hidden");
  exportChat();
});

menuClear.addEventListener("click", () => {
  menuEl.classList.add("hidden");
  clearHistory();
});

searchBtn.addEventListener("click", () => {
  if (searchBar.classList.contains("hidden")) openSearch();
  else closeSearch();
});
searchClose.addEventListener("click", closeSearch);
searchInput.addEventListener("input", () => {
  state.searchQuery = searchInput.value;
  applySearchFilter();
});
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSearch();
});

menuTheme.addEventListener("click", () => {
  menuEl.classList.add("hidden");
  applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
});

// главный экран: создание чатов, вход по ссылке, выход из чата
newGroupBtn.addEventListener("click", () => {
  showSetupError("");
  showCreateGroupError("");
  linkBox.classList.add("hidden");
  state.pendingInviteChat = null;
  try { myNameInput.value = localStorage.getItem("seqrchat-profile-name") || ""; } catch (_) {}
  groupNameInput.value = "";
  createGroupBox.classList.remove("hidden");
  setTimeout(() => { try { groupNameInput.focus(); } catch (_) {} }, 30);
});

createGroupCancel.addEventListener("click", () => {
  createGroupBox.classList.add("hidden");
  showCreateGroupError("");
});

createGroupSubmit.addEventListener("click", async () => {
  const name = groupNameInput.value.trim().slice(0, 80);
  const myName = myNameInput.value.trim().slice(0, 50);
  if (!name) { showCreateGroupError("Введите название группы"); try { groupNameInput.focus(); } catch (_) {} return; }
  if (!myName) { showCreateGroupError("Введите ваше имя"); try { myNameInput.focus(); } catch (_) {} return; }
  showCreateGroupError("");
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const chat = {
    channel: b64url.encode(await SC.sha256(raw)), keyB64: b64url.encode(raw),
    name, type: "group", myName, createdAt: Date.now(),
    lastTs: 0, lastPreview: "", lastSender: "", unread: 0,
  };
  state.chats.push(chat);
  saveChatRecord(chat);
  try { localStorage.setItem("seqrchat-profile-name", myName); } catch (_) {}
  createGroupBox.classList.add("hidden");
  showInviteLink(chat);
});

createKeyBtn.addEventListener("click", async () => {
  showSetupError("");
  showCreateGroupError("");
  createGroupBox.classList.add("hidden");
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const chat = {
    channel: b64url.encode(await SC.sha256(raw)), keyB64: b64url.encode(raw),
    name: "Чат для двоих", type: "direct", myName: "", createdAt: Date.now(),
    lastTs: 0, lastPreview: "", lastSender: "", unread: 0,
  };
  state.chats.push(chat);
  saveChatRecord(chat);
  showInviteLink(chat);
});

startChatBtn.addEventListener("click", async () => {
  const chat = state.pendingInviteChat;
  if (!chat) return;
  try {
    state.pendingInviteChat = null;
    await activateChat(chat);
  } catch (err) {
    console.error(err);
    toast("Не удалось открыть чат");
  }
});

joinLinkBtn.addEventListener("click", async () => {
  const frag = parseInviteInput(joinLinkInput.value);
  if (!frag) {
    showSetupError("Вставьте ссылку-приглашение целиком (она содержит #k=...).");
    return;
  }
  showSetupError("");
  try {
    await handleInviteFragment(frag);
  } catch (err) {
    console.error(err);
    showSetupError("Не удалось открыть ссылку-приглашение.");
  }
});
joinLinkInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); joinLinkBtn.click(); }
});

joinSubmit.addEventListener("click", async () => {
  const chat = state.pendingJoinChat;
  if (!chat) return;
  const name = joinNameInput.value.trim().slice(0, 50);
  if (!name) { showJoinError("Введите имя"); try { joinNameInput.focus(); } catch (_) {} return; }
  showJoinError("");
  chat.myName = name;
  saveChatRecord(chat);
  try { localStorage.setItem("seqrchat-profile-name", name); } catch (_) {}
  state.pendingJoinChat = null;
  try {
    await activateChat(chat);
  } catch (err) {
    console.error(err);
    toast("Не удалось войти в чат");
  }
});
joinNameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); joinSubmit.click(); }
});
joinCancel.addEventListener("click", () => {
  state.pendingJoinChat = null;
  showHome();
});

backBtn.addEventListener("click", () => {
  if (state.uploading > 0) {
    if (!confirm("Идёт отправка файла. Выйти из чата?")) return;
  }
  if (state.recording) stopRecording(true);
  saveActiveChatMeta();
  showHome();
});

copyBtn.addEventListener("click", async () => {
  const ok = await copyToClipboard(linkInput.value);
  if (ok) {
    copyBtn.textContent = "Скопировано ✓";
    setTimeout(() => { copyBtn.textContent = "Скопировать"; }, 1800);
  } else {
    toast("Не удалось скопировать — выделите ссылку вручную");
  }
});

baseUrlSelect.addEventListener("change", () => {
  state.baseUrl = baseUrlSelect.value.replace(/\/+$/, "");
  updateLinkInput();
});

// ---------- старт ----------
async function start() {
  state.sid = randomId(9);
  try {
    const saved = JSON.parse(localStorage.getItem("seqrchat-own-sids") || "[]");
    if (Array.isArray(saved)) {
      for (const s of saved) if (typeof s === "string" && s) state.ownSids.add(s);
    }
  } catch (_) {}
  state.ownSids.add(state.sid);
  try {
    localStorage.setItem("seqrchat-own-sids", JSON.stringify([...state.ownSids].slice(-30)));
  } catch (_) {}
  try {
    let uid = localStorage.getItem("seqrchat-uid");
    if (!uid || uid.length < 8) {
      uid = randomId(9);
      localStorage.setItem("seqrchat-uid", uid);
    }
    state.uid = uid;
  } catch (_) {
    state.uid = randomId(9);
  }
  setupTheme();
  buildEmojiPanel();
  setupMic();
  await loadConfig();
  state.chats = await loadChatRecords();
  if ("Notification" in window && Notification.permission === "granted") {
    state.notifyEnabled = true;
  }
  updateNotifyMenu();

  const frag = readInviteFragment();
  if (frag) {
    try {
      await handleInviteFragment(frag);
      return;
    } catch (err) {
      console.error("Ошибка открытия ссылки:", err);
      showHome("Не удалось открыть ссылку-приглашение.");
      return;
    }
  }
  showHome();
}

function showFatalError(message) {
  try {
    chatEl.classList.add("hidden");
    joinEl.classList.add("hidden");
    setupEl.classList.remove("hidden");
    resetHomeForms();
    showSetupError(message || "Не удалось запустить приложение. Обновите страницу.");
  } catch (_) {
    try {
      const box = document.createElement("div");
      box.style.cssText = "position:fixed;left:0;right:0;top:0;padding:16px;background:#7a1f1f;color:#fff;z-index:99999;font-family:sans-serif";
      box.textContent = message || "Не удалось запустить приложение";
      document.body.appendChild(box);
    } catch (__) {}
  }
}

window.addEventListener("hashchange", () => {
  const frag = readInviteFragment();
  if (!frag) return;
  handleInviteFragment(frag).catch((err) => {
    console.error("Ошибка открытия ссылки:", err);
    showHome("Не удалось открыть ссылку-приглашение.");
  });
});

start().catch((err) => {
  console.error("Ошибка запуска:", err);
  showFatalError("Не удалось запустить seqrChat: " + (err && err.message ? err.message : err));
});

