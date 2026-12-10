// Bubbles UI. Rust owns the server connection (and the password); this file only renders what
// commands return and what arrives on the `bb` event. All server text goes into the DOM through
// textContent / text nodes, never innerHTML.

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const appWindow = window.__TAURI__.webviewWindow.getCurrentWebviewWindow();
// Set (to a chat GUID) in a popped-out conversation window; see open_chat_window in Rust
const POPOUT = window.__POPOUT__ ?? null;

const $ = (id) => document.getElementById(id);
const OBJ = "￼"; // attachment placeholder character in message text

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function svg(markup) {
  const t = document.createElement("template");
  t.innerHTML = markup; // static, trusted markup only
  return t.content.firstChild;
}

/** Make `parent`'s children exactly `nodes`, touching only what moved, so unchanged elements keep
 *  their layout, images and animations instead of being detached and reinserted. */
function reconcile(parent, nodes) {
  let cur = parent.firstChild;
  for (const n of nodes) {
    if (n === cur) cur = cur.nextSibling;
    else parent.insertBefore(n, cur);
  }
  while (cur) {
    const next = cur.nextSibling;
    cur.remove();
    cur = next;
  }
}

// ── State ────────────────────────────────────────────────────────

const state = {
  privateApi: false,
  chats: [], // newest first
  chatByGuid: new Map(),
  contacts: new Map(), // normalized address → { name, avatar }
  convos: new Map(), // chatGuid → { msgs: [], byGuid: Map, done, loading }
  active: null,
  search: "",
  pendingFiles: [], // staged files: { id, name, mime, size, url }
  typing: new Set(),
};

// Attachments we sent, by server guid → the local file's URL, so they don't refetch from the Mac
const localMedia = new Map();
// Our pending sends that carry a file: tempGuid → local URL
const sentFiles = new Map();

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  },
};
// Last time each chat was looked at in Bubbles; without the Private API we can't mark read on the Mac
const seen = store.get("seen", {});
const markSeen = (guid, ts = Date.now()) => {
  seen[guid] = Math.max(seen[guid] || 0, ts);
  store.set("seen", seen);
};
// Popped-out chats share this storage: reading a chat there clears its dot in the main window
window.addEventListener("storage", (e) => {
  if (e.key !== "seen") return;
  for (const [guid, ts] of Object.entries(store.get("seen", {}))) seen[guid] = Math.max(seen[guid] || 0, ts);
  renderChats();
});

// ── Names & avatars ──────────────────────────────────────────────

function normAddr(a) {
  if (!a) return "";
  if (a.includes("@")) return a.trim().toLowerCase();
  const digits = a.replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function prettyAddr(a) {
  const d = (a || "").replace(/\D/g, "");
  if (a?.startsWith("+1") && d.length === 11) return `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  return a || "Unknown";
}

function contactFor(address) {
  return state.contacts.get(normAddr(address));
}

function nameFor(address, short = false) {
  const c = contactFor(address);
  if (!c) return prettyAddr(address);
  return short ? c.name.split(" ")[0] : c.name;
}

function chatTitle(chat) {
  if (chat.displayName) return chat.displayName;
  const ps = chat.participants || [];
  if (ps.length === 1) return nameFor(ps[0].address);
  if (!ps.length) return prettyAddr(chat.chatIdentifier);
  const names = ps.map((p) => nameFor(p.address, true));
  return names.length > 3 ? `${names.slice(0, 3).join(", ")} & ${names.length - 3} more` : names.join(", ");
}

const isGroup = (chat) => chat.style === 43 || chat.guid.includes(";+;");
const isSms = (chat) => chat.guid.startsWith("SMS;");

function initials(name) {
  const parts = name.replace(/[^\p{L}\s]/gu, "").trim().split(/\s+/).filter(Boolean);
  return parts.length ? (parts[0][0] + (parts.length > 1 ? parts.at(-1)[0] : "")).toUpperCase() : "";
}

const PERSON = '<svg viewBox="0 0 24 24"><circle cx="12" cy="8.5" r="4.5"/><path d="M3.5 21c.8-4.4 4.3-7 8.5-7s7.7 2.6 8.5 7z"/></svg>';

function avatarFor(address, small = false) {
  const c = contactFor(address);
  const el = h("div", { class: small ? "avatar small" : "avatar" });
  if (c?.avatar) el.append(h("img", { src: c.avatar, alt: "", decoding: "async" }));
  else if (c && initials(c.name)) el.append(initials(c.name));
  else el.append(svg(PERSON));
  return el;
}

function chatAvatar(chat) {
  const ps = chat.participants || [];
  if (!isGroup(chat) || ps.length < 2) return avatarFor(ps[0]?.address);
  return h("div", { class: "avatar group" }, avatarFor(ps[0].address, true), avatarFor(ps[1].address, true));
}

// ── Formatting ───────────────────────────────────────────────────

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "long" });
const dateFmt = new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric", year: "2-digit" });
const longDateFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x.getTime(); }

function listTime(ts) {
  if (!ts) return "";
  const today = startOfDay(Date.now());
  if (ts >= today) return timeFmt.format(ts);
  if (ts >= today - 864e5) return "Yesterday";
  if (ts >= today - 6 * 864e5) return dayFmt.format(ts);
  return dateFmt.format(ts);
}

function stampDay(ts) {
  const today = startOfDay(Date.now());
  if (ts >= today) return "Today";
  if (ts >= today - 864e5) return "Yesterday";
  if (ts >= today - 6 * 864e5) return dayFmt.format(ts);
  return longDateFmt.format(ts);
}

const stampLabel = (ts) => `${stampDay(ts)} ${timeFmt.format(ts)}`;

function stamp(ts) {
  return h("div", { class: "stamp" }, h("b", {}, stampDay(ts)), " ", timeFmt.format(ts));
}

const cleanText = (t) => (t || "").replaceAll(OBJ, "").trim();
const emojiOnly = (t) => /^(\p{Extended_Pictographic}|\p{Emoji_Component}|‍|️){1,8}$/u.test(t) && !/^\d+$/.test(t);

function fileKind(a) {
  const m = a.mimeType || "";
  if (m.startsWith("image/")) return "Image";
  if (m.startsWith("video/")) return "Video";
  if (m.startsWith("audio/")) return "Audio";
  return "File";
}

function previewText(m) {
  if (!m) return "";
  const text = cleanText(m.text);
  if (text) return text;
  const atts = m.attachments || [];
  if (atts.length) {
    const kind = fileKind(atts[0]);
    return `Attachment: ${atts.length} ${kind}${atts.length > 1 ? "s" : ""}`;
  }
  return "";
}

function linkify(text) {
  const out = [];
  const re = /\bhttps?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]'"]/gi;
  let last = 0;
  for (const m of text.matchAll(re)) {
    out.push(text.slice(last, m.index));
    const url = m[0];
    out.push(h("a", { href: "#", onclick: (e) => { e.preventDefault(); invoke("open_url", { url }); } }, url));
    last = m.index + url.length;
  }
  out.push(text.slice(last));
  return out;
}

const media = (kind, id, thumb) =>
  `bbmedia://localhost/${kind}/${encodeURIComponent(id)}${thumb ? `?thumb=${thumb}` : ""}`;

// ── Reactions & system messages ──────────────────────────────────

const TAPBACK = { love: "♥️", like: "👍", dislike: "👎", laugh: "😂", emphasize: "‼️", question: "❓" };

const isReaction = (m) => m.associatedMessageGuid && m.associatedMessageType && m.associatedMessageType !== "sticker";
const reactionTarget = (m) => m.associatedMessageGuid.replace(/^bp:/, "").split("/").at(-1);
const senderKey = (m) => (m.isFromMe ? "me" : m.handle?.address || "?");

/** target guid → [{ type, mine }], latest reaction per sender wins, "-x" removes x */
function collectReactions(msgs) {
  const per = new Map();
  for (const m of msgs) {
    if (!isReaction(m)) continue;
    const target = reactionTarget(m);
    if (!per.has(target)) per.set(target, new Map());
    const t = m.associatedMessageType;
    if (t.startsWith("-")) per.get(target).delete(senderKey(m));
    else per.get(target).set(senderKey(m), t);
  }
  const out = new Map();
  for (const [target, bySender] of per) {
    out.set(target, [...bySender].map(([who, type]) => ({ type, mine: who === "me" })));
  }
  return out;
}

function systemText(m) {
  const who = m.isFromMe ? "You" : nameFor(m.handle?.address);
  if (m.itemType === 2) return `${who} named the conversation “${m.groupTitle || ""}”`;
  if (m.itemType === 1) return m.groupActionType === 0 ? `${who} added someone to the conversation` : `${who} removed someone from the conversation`;
  if (m.itemType === 3) {
    if (m.groupActionType === 0) return `${who} left the conversation`;
    if (m.groupActionType === 1) return `${who} changed the group photo`;
    if (m.groupActionType === 2) return `${who} removed the group photo`;
  }
  return null;
}

// ── Chat list ────────────────────────────────────────────────────

function isUnread(chat) {
  const m = chat.lastMessage;
  if (!m || m.isFromMe || m.dateRead) return false;
  return (m.dateCreated || 0) > (seen[chat.guid] || 0);
}

// chatGuid → { sig, el }: rows are rebuilt only when something shown in them changes
const rowCache = new Map();

function chatRow(chat) {
  const title = chatTitle(chat);
  const preview = previewText(chat.lastMessage);
  const time = listTime(chat.lastMessage?.dateCreated);
  const selected = chat.guid === state.active;
  const unread = isUnread(chat) && !selected;
  const sig = [title, preview, time, selected, unread].join("\0");
  const hit = rowCache.get(chat.guid);
  if (hit?.sig === sig) return hit.el;
  const el = h("div", {
    class: `chat-row${selected ? " selected" : ""}`,
    onclick: () => openChat(chat.guid),
    oncontextmenu: (e) => chatMenu(e, chat),
  },
    unread ? h("span", { class: "unread-dot" }) : null,
    // Keep the avatar element across rebuilds so its photo isn't decoded again
    hit?.el.querySelector(".avatar") ?? chatAvatar(chat),
    h("div", { class: "body" },
      h("div", { class: "line1" },
        h("span", { class: "name" }, title),
        h("span", { class: "time" }, time)),
      h("div", { class: "preview" }, preview)));
  rowCache.set(chat.guid, { sig, el });
  return el;
}

function renderChats() {
  if (POPOUT) return; // no list in a popped-out chat
  const q = state.search.toLowerCase();
  const rows = state.chats
    .filter((c) => !q || chatTitle(c).toLowerCase().includes(q) || previewText(c.lastMessage).toLowerCase().includes(q))
    .map(chatRow);
  reconcile($("chat-list"), rows);
}

/** Contact photos arrive as base64; turn each into a blob URL once rather than putting megabytes
 *  of data: URIs into the DOM on every render. */
function blobUrl(base64, type = "image/jpeg") {
  try {
    const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
    return URL.createObjectURL(new Blob([bytes], { type }));
  } catch {
    return null;
  }
}

async function loadChats() {
  const chats = await invoke("list_chats");
  state.chats = chats;
  state.chatByGuid = new Map(chats.map((c) => [c.guid, c]));
  renderChats();
}

async function loadContacts() {
  try {
    const contacts = await invoke("get_contacts");
    for (const c of contacts) {
      const name = c.displayName || [c.firstName, c.lastName].filter(Boolean).join(" ") || c.nickname;
      if (!name) continue;
      const entry = { name, avatar: c.avatar ? blobUrl(c.avatar) : null };
      for (const p of [...(c.phoneNumbers || []), ...(c.emails || [])]) {
        state.contacts.set(normAddr(p.address), entry);
      }
    }
  } catch (e) {
    console.warn("contacts", e);
  }
}

/** Move a chat to the top with a new last message (or add it if it's new to us). */
function bumpChat(chatGuid, msg) {
  let chat = state.chatByGuid.get(chatGuid);
  if (!chat) {
    const fromMsg = msg.chats?.find((c) => c.guid === chatGuid);
    if (!fromMsg) return void loadChats();
    chat = { ...fromMsg, participants: fromMsg.participants || (msg.handle ? [msg.handle] : []) };
    state.chatByGuid.set(chatGuid, chat);
  }
  const cur = chat.lastMessage;
  if (!cur || (msg.dateCreated || 0) >= (cur.dateCreated || 0) || cur.guid === msg.guid) chat.lastMessage = msg;
  state.chats = [chat, ...state.chats.filter((c) => c.guid !== chatGuid)];
  state.chats.sort((a, b) => (b.lastMessage?.dateCreated || 0) - (a.lastMessage?.dateCreated || 0));
  renderChats();
}

// ── Conversation ─────────────────────────────────────────────────

function convo(guid) {
  if (!state.convos.has(guid)) state.convos.set(guid, { msgs: [], byGuid: new Map(), nodes: new Map(), rendered: false, done: false, loading: false });
  return state.convos.get(guid);
}

const byDate = (a, b) => (a.dateCreated || 0) - (b.dateCreated || 0);

/** Insert or replace by guid (or by tempGuid for our optimistic sends); keeps date order unless
 *  `sort` is false, for batches that sort once at the end. */
function upsert(c, msg, sort = true) {
  let resort = false;
  if (msg.tempGuid && c.byGuid.has(msg.tempGuid)) {
    const i = c.msgs.indexOf(c.byGuid.get(msg.tempGuid));
    c.byGuid.delete(msg.tempGuid);
    if (c.byGuid.has(msg.guid)) c.msgs.splice(i, 1);
    else {
      c.msgs[i] = msg;
      c.byGuid.set(msg.guid, msg);
      resort = true; // the server's timestamp replaces ours
    }
  } else if (c.byGuid.has(msg.guid)) {
    const old = c.byGuid.get(msg.guid);
    const merged = { ...old, ...msg };
    c.msgs[c.msgs.indexOf(old)] = merged;
    c.byGuid.set(msg.guid, merged);
    resort = merged.dateCreated !== old.dateCreated;
  } else {
    // Usually the newest message, so appending keeps the order without a sort
    const last = c.msgs.at(-1);
    resort = !!last && (msg.dateCreated || 0) < (last.dateCreated || 0);
    c.msgs.push(msg);
    c.byGuid.set(msg.guid, msg);
  }
  if (sort && resort) c.msgs.sort(byDate);
}

async function loadOlder(guid) {
  const c = convo(guid);
  if (c.loading || c.done) return;
  c.loading = true;
  try {
    const before = c.msgs.find((m) => !m.guid.startsWith("temp-"))?.dateCreated;
    const page = await invoke("get_messages", { chatGuid: guid, before: before ?? null });
    const fresh = page.filter((m) => !c.byGuid.has(m.guid));
    if (!fresh.length) c.done = true;
    for (const m of fresh) upsert(c, m, false);
    c.msgs.sort(byDate);
  } finally {
    c.loading = false;
  }
}

async function openChat(guid) {
  state.active = guid;
  state.pendingFiles = [];
  const chat = state.chatByGuid.get(guid);
  markSeen(guid, chat?.lastMessage?.dateCreated || Date.now());
  invoke("mark_read", { chatGuid: guid }).catch(() => {});
  renderChats();
  renderHeader();
  $("empty").hidden = true;
  $("composer").hidden = false;
  $("input").placeholder = chat && isSms(chat) ? "Text Message" : "iMessage";
  renderPending();
  const c = convo(guid);
  if (!c.msgs.length) {
    $("messages").replaceChildren();
    await loadOlder(guid);
  }
  if (state.active === guid) renderMessages({ stick: true });
  $("input").focus();
}

function renderHeader() {
  const chat = state.chatByGuid.get(state.active);
  if (!chat) return $("conv-header").replaceChildren();
  const subtitle = isGroup(chat) ? `${chat.participants?.length || 0} people` : isSms(chat) ? "Text Message" : "iMessage";
  $("conv-header").replaceChildren(...[
    h("div", { "data-tauri-drag-region": true, style: "display:flex;flex-direction:column;align-items:center;pointer-events:none" },
      h("span", { class: "title" }, chatTitle(chat)),
      h("span", { class: "subtitle" }, subtitle)),
    POPOUT ? null : h("button", { class: "icon-btn pop-out", title: "Open in New Window", onclick: () => popOut(chat) },
      svg('<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-8 8M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>')),
  ].filter(Boolean));
  if (POPOUT) document.title = chatTitle(chat);
}

/** Our own copy of an attachment we sent (or are sending), if we have one. */
const localSrc = (a) => a.localUrl || localMedia.get(a.guid);
const srcFor = (a, thumb) => localSrc(a) || media("att", a.guid, thumb);

function fileSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Open an attachment with the desktop's default app. */
function openExternally(a) {
  if (!a.guid || a.guid.startsWith("local-")) return toast("Still sending; try again in a moment");
  invoke("open_attachment", { guid: a.guid, name: a.transferName || "attachment" }).catch(toast);
}

function fileTile(a, kind) {
  return h("div", { class: "file", onclick: () => openExternally(a) },
    svg(kind === "Video" || kind === "Audio"
      ? '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M10 8.5v7l6-3.5z"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/></svg>'),
    h("div", {},
      h("div", { class: "fname" }, a.transferName || kind),
      h("div", { class: "fsize" }, a.totalBytes ? fileSize(a.totalBytes) : kind)));
}

function bubbleFor(m, reactions) {
  const text = cleanText(m.text);
  const parts = [];
  for (const a of m.attachments || []) {
    if (a.hideAttachment) continue;
    const kind = fileKind(a);
    if (kind === "Video") {
      // Not loaded until played: a poster frame would mean downloading the whole video
      const w = a.width && a.height ? Math.min(260, a.width) : null;
      const style = w ? `aspect-ratio:${a.width}/${a.height};width:${w}px` : null;
      parts.push(h("div", { class: "attachment" },
        h("div", { class: "video", style, title: a.transferName || "Video", onclick: () => lightbox(a) },
          localSrc(a) ? h("video", { src: `${localSrc(a)}#t=0.1`, preload: "metadata", muted: true }) : null,
          h("div", { class: "play" }, svg('<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg>')),
          a.totalBytes ? h("span", { class: "size" }, fileSize(a.totalBytes)) : null)));
    } else if (kind === "Audio") {
      parts.push(h("div", { class: "attachment" },
        h("audio", {
          src: srcFor(a), controls: true, preload: "none",
          onerror: (e) => e.target.replaceWith(fileTile(a, kind)),
        })));
    } else if (kind === "Image") {
      const w = a.width && a.height ? Math.min(320, a.width) : null;
      const style = w ? `aspect-ratio:${a.width}/${a.height};width:${w}px` : null;
      parts.push(h("div", { class: "attachment" },
        h("img", {
          src: srcFor(a, 640), loading: "lazy", decoding: "async", alt: a.transferName || "", style,
          onclick: () => lightbox(a),
          // The Mac doesn't have the file (offloaded to iCloud); only the Private API can fetch it
          onerror: (e) => e.target.replaceWith(h("div", { class: "missing" },
            svg('<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5-8 8"/></svg>'),
            "Photo not on Mac")),
        })));
    } else {
      parts.push(h("div", { class: "attachment" }, fileTile(a, kind)));
    }
    parts.at(-1).addEventListener("contextmenu", (e) => attachmentMenu(e, a));
  }
  if (text) {
    const only = emojiOnly(text);
    const bubble = h("div", { class: `bubble${only ? " emoji-only" : ""}` }, ...linkify(text));
    if (reactions?.length) bubble.append(reactionBadges(reactions));
    parts.push(bubble);
  } else if (reactions?.length && parts.length) {
    parts.at(-1).style.position = "relative";
    parts.at(-1).append(reactionBadges(reactions));
  }
  return parts;
}

function reactionBadges(reactions) {
  return h("div", { class: "reactions" },
    reactions.slice(0, 4).map((r) => h("div", { class: `reaction${r.mine ? " mine" : ""}`, title: r.type }, TAPBACK[r.type] || "•")));
}

// Whether the view should follow new content: true while the user is at (or near) the bottom
let stuck = true;
const box = $("messages");
box.addEventListener("scroll", () => { stuck = box.scrollHeight - box.scrollTop - box.clientHeight < 60; });
// Photos load after layout; keep the bottom in view while they grow (load doesn't bubble, so capture)
box.addEventListener("load", () => { if (stuck) box.scrollTop = box.scrollHeight; }, true);

/** Reuse a message's element while nothing visible about it has changed, so its images aren't
 *  reloaded (collapsing and re-growing the list) and its entrance animation doesn't replay. */
function cachedNode(c, key, sig, build) {
  const hit = c.nodes.get(key);
  if (hit && hit.sig === sig) return hit.el;
  const el = build();
  if (!hit && c.rendered) el.classList.add("new"); // only messages that just arrived animate in
  c.nodes.set(key, { sig, el });
  return el;
}

function renderMessages({ stick = false, prepended = false } = {}) {
  const chat = state.chatByGuid.get(state.active);
  const c = convo(state.active);
  if (stick) stuck = true;
  const fromBottom = box.scrollHeight - box.scrollTop;
  const prevTop = box.scrollTop;

  const reactions = collectReactions(c.msgs);
  const visible = c.msgs.filter((m) => !isReaction(m) && (m.itemType === 0 || m.itemType == null || systemText(m)));
  const group = chat && isGroup(chat);
  const lastOut = [...visible].reverse().find((m) => m.isFromMe && m.itemType !== 2 && !m.itemType);

  const nodes = [cachedNode(c, "spacer", "", () => h("div", { class: "spacer" }))];
  if (!c.done) nodes.push(cachedNode(c, "load-more", "", () => h("div", { class: "load-more" }, "Scroll up for earlier messages")));

  let prev = null;
  visible.forEach((m, i) => {
    const next = visible[i + 1];
    const ts = m.dateCreated || 0;
    const gap = !prev || ts - (prev.dateCreated || 0) > 60 * 60 * 1000;
    if (gap) nodes.push(cachedNode(c, `stamp-${ts}`, stampLabel(ts), () => stamp(ts)));

    if (m.itemType) {
      const text = systemText(m);
      nodes.push(cachedNode(c, m.guid, text, () => h("div", { class: "system-line" }, text)));
      prev = m;
      return;
    }

    const same = (a, b) => a && b && !a.itemType && !b.itemType && senderKey(a) === senderKey(b);
    const first = gap || !same(prev, m);
    const nextGap = next && (next.dateCreated || 0) - ts > 60 * 60 * 1000;
    const last = !next || nextGap || !same(m, next);

    const cls = ["msg", m.isFromMe ? "out" : "in", first && "first", last && "last",
      chat && isSms(chat) && m.isFromMe && "sms", m._pending && "pending", m.error && "failed"].filter(Boolean).join(" ");
    const showSender = group && first && !m.isFromMe;
    let receipt = null;
    if (!m.error && m === lastOut) {
      if (m._pending) receipt = ["Sending…"];
      else if (m.dateRead && !group) receipt = ["Read", timeFmt.format(m.dateRead)];
      else if (m.dateDelivered || m.isDelivered) receipt = ["Delivered"];
    }
    const myReactions = reactions.get(m.guid);
    // Our sends keep their tempGuid after the server confirms them, so the element survives that swap
    const key = m.tempGuid || m.guid;
    const sig = JSON.stringify([cls, showSender, m.text, (m.attachments || []).map((a) => [a.guid, localSrc(a)]), myReactions, receipt, m.error]);
    nodes.push(cachedNode(c, key, sig, () => {
      const el = h("div", { class: cls });
      if (showSender) el.append(h("div", { class: "sender" }, nameFor(m.handle?.address, true)));
      el.append(...bubbleFor(m, myReactions));
      if (m.error) el.append(h("div", { class: "error" }, "Not Delivered"));
      else if (receipt) {
        el.append(h("div", { class: "receipt" }, receipt.length > 1 ? h("span", {}, h("b", {}, receipt[0]), " ", receipt[1]) : receipt[0]));
      }
      return el;
    }));
    prev = m;
  });

  if (state.typing.has(state.active)) {
    nodes.push(cachedNode(c, "typing", "", () => h("div", { class: "msg in typing last" }, h("div", { class: "bubble" }, h("i"), h("i"), h("i")))));
  }

  reconcile(box, nodes);
  c.rendered = true;
  if (stuck) box.scrollTop = box.scrollHeight;
  // Older messages went in above: keep what the user was reading in the same place
  else if (prepended) box.scrollTop = box.scrollHeight - fromBottom;
  else box.scrollTop = prevTop;
}

box.addEventListener("scroll", async () => {
  if (box.scrollTop > 80 || !state.active) return;
  const guid = state.active;
  const c = convo(guid);
  if (c.loading || c.done) return;
  await loadOlder(guid);
  if (state.active === guid) renderMessages({ prepended: true });
});

function closeLightbox() {
  const box = document.querySelector(".lightbox");
  box?.querySelector("video")?.pause(); // a detached video keeps playing
  box?.remove();
}

function lightbox(a) {
  closeLightbox();
  let content;
  if (fileKind(a) === "Video") {
    const loading = h("div", { class: "lightbox-note" }, "Loading video…");
    const video = h("video", {
      src: srcFor(a), controls: true, autoplay: true,
      onloadeddata: () => loading.remove(),
      // A codec GStreamer can't decode here: hand it to the desktop's video player
      onerror: () => { closeLightbox(); toast("Can't play this video here; opening it in your video player"); openExternally(a); },
    });
    content = [loading, video];
  } else {
    content = [h("img", { src: srcFor(a), alt: a.transferName || "" })];
  }
  // Clicks on the video's controls shouldn't close it; anywhere else (or an image) does
  const box = h("div", { class: "lightbox", onclick: (e) => { if (e.target.tagName !== "VIDEO") closeLightbox(); } }, ...content);
  box.addEventListener("contextmenu", (e) => attachmentMenu(e, a));
  document.body.append(box);
}

// ── Attachment menu ──────────────────────────────────────────────

function closeMenu() {
  document.querySelector(".context-menu")?.remove();
}

/** Right-click on a photo, video, audio clip or file. */
function attachmentMenu(e, a) {
  e.preventDefault();
  e.stopPropagation();
  closeMenu();
  const sending = !a.guid || a.guid.startsWith("local-");
  const name = a.transferName || "attachment";
  const run = (fn) => () => { closeMenu(); if (sending) return toast("Still sending; try again in a moment"); fn(); };
  const items = [
    ["Open", run(() => openExternally(a))],
    ["Save As…", run(() => invoke("save_attachment", { guid: a.guid, name }).then((saved) => saved && toast(`Saved ${name}`), toast))],
  ];
  if (fileKind(a) === "Image") items.push(["Copy Image", run(() => invoke("copy_image", { guid: a.guid }).then(() => toast("Copied"), toast))]);
  showMenu(e, items);
}

/** Right-click on a conversation in the list. */
function chatMenu(e, chat) {
  e.preventDefault();
  closeMenu();
  showMenu(e, [["Open in New Window", () => { closeMenu(); popOut(chat); }]]);
}

function popOut(chat) {
  invoke("open_chat_window", { chatGuid: chat.guid, title: chatTitle(chat) }).catch(toast);
}

/** A menu of [label, onclick] at the pointer. */
function showMenu(e, items) {
  const menu = h("div", { class: "context-menu" }, items.map(([label, onclick]) => h("button", { onclick }, label)));
  document.body.append(menu);
  // Keep it inside the window
  const { innerWidth: w, innerHeight: hgt } = window;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(e.clientX, w - r.width - 6)}px`;
  menu.style.top = `${Math.min(e.clientY, hgt - r.height - 6)}px`;
}

document.addEventListener("mousedown", (e) => { if (!e.target.closest(".context-menu")) closeMenu(); });
window.addEventListener("blur", closeMenu);
$("messages").addEventListener("scroll", closeMenu, { passive: true });

// ── Sending ──────────────────────────────────────────────────────

const tempGuid = () => `temp-${crypto.randomUUID()}`;

function optimistic(chatGuid, fields) {
  const guid = tempGuid();
  const msg = { guid, tempGuid: guid, isFromMe: true, dateCreated: Date.now(), itemType: 0, attachments: [], _pending: true, ...fields };
  const c = convo(chatGuid);
  upsert(c, msg);
  bumpChat(chatGuid, msg);
  if (state.active === chatGuid) renderMessages({ stick: true });
  return guid;
}

/** Once the server knows our sent file by its guid, keep showing our local copy of it. */
function rememberLocal(m) {
  const url = m.tempGuid && sentFiles.get(m.tempGuid);
  const att = m.attachments?.[0];
  if (url && att?.guid) {
    localMedia.set(att.guid, url);
    sentFiles.delete(m.tempGuid);
  }
}

function settle(chatGuid, temp, result) {
  const c = convo(chatGuid);
  if (result?.guid) {
    rememberLocal({ ...result, tempGuid: temp });
    upsert(c, { ...result, tempGuid: temp });
  }
  bumpChat(chatGuid, result?.guid ? result : c.byGuid.get(temp));
  if (state.active === chatGuid) renderMessages();
}

function fail(chatGuid, temp, err) {
  const c = convo(chatGuid);
  const m = c.byGuid.get(temp);
  if (m) { m._pending = false; m.error = 1; }
  if (state.active === chatGuid) renderMessages();
  toast(err);
}

async function send() {
  const chatGuid = state.active;
  if (!chatGuid) return;
  const input = $("input");
  const text = input.value.trim();
  const files = state.pendingFiles;
  if (!text && !files.length) return;
  input.value = "";
  state.pendingFiles = [];
  renderPending();
  autosize();

  for (const f of files) {
    const att = { guid: `local-${f.id}`, localUrl: f.url, transferName: f.name, mimeType: f.mime, totalBytes: f.size };
    const temp = optimistic(chatGuid, { text: "", attachments: [att] });
    sentFiles.set(temp, f.url);
    invoke("send_attachment", { chatGuid, id: f.id, tempGuid: temp }).then((r) => settle(chatGuid, temp, r), (e) => fail(chatGuid, temp, e));
  }
  if (text) {
    const temp = optimistic(chatGuid, { text });
    invoke("send_text", { chatGuid, text, tempGuid: temp }).then((r) => settle(chatGuid, temp, r), (e) => fail(chatGuid, temp, e));
  }
}

function addPending(files) {
  if (!state.active || !files?.length) return;
  state.pendingFiles.push(...files);
  renderPending();
  $("input").focus();
}

function pendingPreview(f) {
  const kind = fileKind({ mimeType: f.mime });
  if (kind === "Image") return h("img", { src: f.url, alt: "", decoding: "async" });
  if (kind === "Video") {
    return h("div", { class: "vthumb" },
      h("video", { src: `${f.url}#t=0.1`, preload: "metadata", muted: true }),
      svg('<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg>'));
  }
  return null;
}

function renderPending() {
  $("pending-files").replaceChildren(...state.pendingFiles.map((f, i) => {
    const preview = pendingPreview(f);
    const remove = h("button", { title: "Remove", onclick: () => { state.pendingFiles.splice(i, 1); renderPending(); } }, "✕");
    return preview
      ? h("div", { class: "thumb", title: f.name }, preview, remove)
      : h("div", { class: "chip", title: f.name }, h("span", {}, f.name), h("span", { class: "fsize" }, fileSize(f.size)), remove);
  }));
  updateSend();
}

function updateSend() {
  const ready = !!$("input").value.trim() || state.pendingFiles.length > 0;
  const btn = $("send");
  if (btn.classList.contains("ready") !== ready) btn.classList.toggle("ready", ready);
}

// Grow the field with its text. Where CSS can do it (field-sizing) there's nothing to do here;
// otherwise measure only when the text may have changed line count, since measuring forces a
// layout of the whole conversation.
const fieldSizing = CSS.supports("field-sizing", "content");
let lastLength = 0;
function autosize() {
  const t = $("input");
  if (!fieldSizing) {
    const shrank = t.value.length < lastLength;
    if (shrank) t.style.height = "auto";
    if (shrank || t.scrollHeight > t.clientHeight) t.style.height = `${Math.min(t.scrollHeight, 140)}px`;
  }
  lastLength = t.value.length;
  updateSend();
}

$("input").addEventListener("input", autosize);
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
// Copied files and images become attachments. WebKit doesn't give the page pasted files, so Rust
// reads the clipboard; text it leaves to us.
$("input").addEventListener("paste", async (e) => {
  e.preventDefault();
  const text = e.clipboardData?.getData("text/plain") || "";
  let files = null;
  try {
    files = await invoke("paste_clipboard");
  } catch (err) {
    toast(err);
  }
  if (files?.length) addPending(files);
  else if (text) document.execCommand("insertText", false, text); // keeps undo working
});
$("send").addEventListener("click", send);
$("attach").addEventListener("click", async () => {
  addPending(await invoke("pick_files"));
  $("input").focus();
});
// Files dragged onto the window: Rust takes the drag on the GTK side, stages the files by path
// (like picked ones) and reports here (see drop.rs).
// Sent to this window only, so a drop on a pop-out doesn't attach in the main window too
appWindow.listen("drop", ({ payload: { over, files } }) => {
  $("conversation").classList.toggle("dropping", !!over && !!state.active);
  if (!files) return;
  if (!files.length) toast("Only files can be attached");
  else if (!state.active) toast("Open a conversation first");
  else addPending(files);
});
// Other drags (text, links) reach the page; none of them should navigate it
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => e.preventDefault());

// ── Live events ──────────────────────────────────────────────────

let bannerTimer;
function toast(text) {
  document.querySelector(".banner")?.remove();
  const b = h("div", { class: "banner" }, String(text));
  $("conversation").append(b);
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => b.remove(), 4000);
}

function messageChat(m) {
  if (m.chats?.[0]?.guid) return m.chats[0].guid;
  // Updates without chat info: find the conversation that already has this message
  for (const [guid, c] of state.convos) if (c.byGuid.has(m.guid) || c.byGuid.has(m.tempGuid)) return guid;
  return null;
}

function notifyFor(chatGuid, m) {
  // The main window notifies for every chat, including popped-out ones (Rust skips a focused one)
  if (POPOUT || m.isFromMe || m.itemType) return;
  if (document.hasFocus() && state.active === chatGuid) return;
  const chat = state.chatByGuid.get(chatGuid);
  const sender = nameFor(m.handle?.address);
  const title = chat && isGroup(chat) ? `${sender} · ${chatTitle(chat)}` : sender;
  invoke("notify", { chatGuid, title, body: previewText(m) || "New message" }).catch(() => {});
}

function onMessage(m, { isNew }) {
  const chatGuid = messageChat(m);
  if (!chatGuid) return;
  const c = convo(chatGuid);
  // Our own sends arrive twice (with and without tempGuid); a known guid is just an update
  const known = c.byGuid.has(m.guid) || (m.tempGuid && c.byGuid.has(m.tempGuid));
  rememberLocal(m);
  upsert(c, m);
  if (isNew && !known) {
    notifyFor(chatGuid, m);
    if (state.active === chatGuid && document.hasFocus()) markSeen(chatGuid, m.dateCreated);
    state.typing.delete(chatGuid);
  }
  // Re-renders the chat list (once), after any change to its unread state above
  if (!isReaction(m)) bumpChat(chatGuid, c.byGuid.get(m.guid));
  if (state.active === chatGuid) renderMessages();
}

let wasDisconnected = false;
listen("bb", async ({ payload: { type, data } }) => {
  switch (type) {
    case "new-message":
      return onMessage(data, { isNew: true });
    case "updated-message":
    case "message-send-error":
      return onMessage(data, { isNew: false });
    case "typing-indicator":
      if (data.display) state.typing.add(data.guid); else state.typing.delete(data.guid);
      if (state.active === data.guid) renderMessages();
      return;
    case "chat-read-status-changed":
      if (data.read || data.status) markSeen(data.chatGuid);
      return renderChats();
    case "group-name-change":
    case "participant-added":
    case "participant-removed":
    case "participant-left":
      await loadChats();
      if (data) onMessage(data, { isNew: false });
      return renderHeader();
    case "disconnected":
      wasDisconnected = true;
      return toast("Reconnecting…");
    case "connected":
      // Catch up on anything missed while the socket was down
      if (wasDisconnected) {
        wasDisconnected = false;
        await loadChats();
        if (state.active) {
          const c = convo(state.active);
          const page = await invoke("get_messages", { chatGuid: state.active, before: null });
          for (const m of page) upsert(c, m, false);
          c.msgs.sort(byDate);
          renderMessages();
        }
      }
  }
});

// ── Window chrome ────────────────────────────────────────────────

// The main window hides to the tray; a popped-out chat closes
if (POPOUT) document.body.classList.add("popout");
document.querySelectorAll(".traffic button").forEach((b) => b.addEventListener("click", () => {
  const action = POPOUT && b.dataset.win === "hide" ? "close" : b.dataset.win;
  appWindow[action]();
}));
appWindow.onResized(async () => $("window").classList.toggle("maximized", await appWindow.isMaximized()));
appWindow.onFocusChanged(({ payload: focused }) => {
  document.body.classList.toggle("unfocused", !focused);
  if (focused && state.active) {
    const chat = state.chatByGuid.get(state.active);
    markSeen(state.active, chat?.lastMessage?.dateCreated);
    renderChats();
  }
});
$("search").addEventListener("input", (e) => { state.search = e.target.value; renderChats(); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeMenu(); closeLightbox(); }
  if (e.ctrlKey && e.key === "f") { e.preventDefault(); $("search").focus(); }
});

// ── Connect ──────────────────────────────────────────────────────

async function start(serverUrl, password) {
  // A popped-out chat shares the main window's connection; connecting again would restart it
  const info = POPOUT ? { privateApi: false } : await invoke("connect", { serverUrl, password: password || null });
  state.privateApi = info.privateApi;
  $("connect").hidden = true;
  $("window").hidden = false;
  if (POPOUT) {
    await Promise.all([loadChats(), loadContacts()]);
    return openChat(POPOUT);
  }
  // Contacts (with their photos) can be slow; show the chats meanwhile and name them after
  await Promise.all([
    loadChats(),
    loadContacts().then(() => { rowCache.clear(); renderChats(); if (state.active) renderHeader(); }),
  ]);
}

$("connect-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("connect-btn");
  btn.disabled = true;
  btn.textContent = "Connecting…";
  $("connect-error").textContent = "";
  try {
    await start($("server-url").value, $("server-password").value);
    $("server-password").value = "";
  } catch (err) {
    $("connect-error").textContent = String(err);
  } finally {
    btn.disabled = false;
    btn.textContent = "Connect";
  }
});

$("sign-out").addEventListener("click", async () => {
  await invoke("disconnect");
  state.active = null;
  state.convos.clear();
  state.pendingFiles = [];
  rowCache.clear();
  $("messages").replaceChildren();
  $("composer").hidden = true;
  $("empty").hidden = false;
  $("conv-header").replaceChildren();
  $("window").hidden = true;
  $("connect").hidden = false;
});

(async () => {
  const setup = await invoke("get_setup");
  $("server-url").value = setup.serverUrl || "";
  if (setup.serverUrl && setup.hasPassword) {
    try {
      return await start(setup.serverUrl, null);
    } catch (err) {
      $("connect-error").textContent = String(err);
    }
  }
  $("connect").hidden = false;
})();
