// Bubbles UI. Rust owns the server connection (and the password); this file only renders what
// commands return and what arrives on the `bb` event. All server text goes into the DOM through
// textContent / text nodes, never innerHTML.

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const appWindow = window.__TAURI__.window.getCurrentWindow();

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

// ── State ────────────────────────────────────────────────────────

const state = {
  privateApi: false,
  chats: [], // newest first
  chatByGuid: new Map(),
  contacts: new Map(), // normalized address → { name, avatar }
  convos: new Map(), // chatGuid → { msgs: [], byGuid: Map, done, loading }
  active: null,
  search: "",
  pendingFiles: [],
  typing: new Set(),
};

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
  if (c?.avatar) el.append(h("img", { src: `data:image/jpeg;base64,${c.avatar}`, alt: "" }));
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

function stamp(ts) {
  const today = startOfDay(Date.now());
  let day;
  if (ts >= today) day = "Today";
  else if (ts >= today - 864e5) day = "Yesterday";
  else if (ts >= today - 6 * 864e5) day = dayFmt.format(ts);
  else day = longDateFmt.format(ts);
  return h("div", { class: "stamp" }, h("b", {}, day), " ", timeFmt.format(ts));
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

function renderChats() {
  const list = $("chat-list");
  const q = state.search.toLowerCase();
  const rows = state.chats
    .filter((c) => !q || chatTitle(c).toLowerCase().includes(q) || previewText(c.lastMessage).toLowerCase().includes(q))
    .map((chat) =>
      h("div", {
        class: `chat-row${chat.guid === state.active ? " selected" : ""}`,
        onclick: () => openChat(chat.guid),
      },
        isUnread(chat) && chat.guid !== state.active ? h("span", { class: "unread-dot" }) : null,
        chatAvatar(chat),
        h("div", { class: "body" },
          h("div", { class: "line1" },
            h("span", { class: "name" }, chatTitle(chat)),
            h("span", { class: "time" }, listTime(chat.lastMessage?.dateCreated))),
          h("div", { class: "preview" }, previewText(chat.lastMessage))),
      ));
  list.replaceChildren(...rows);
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
      for (const p of [...(c.phoneNumbers || []), ...(c.emails || [])]) {
        state.contacts.set(normAddr(p.address), { name, avatar: c.avatar || null });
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

/** Insert or replace by guid (or by tempGuid for our optimistic sends); keeps date order. */
function upsert(c, msg) {
  if (msg.tempGuid && c.byGuid.has(msg.tempGuid)) {
    const i = c.msgs.indexOf(c.byGuid.get(msg.tempGuid));
    c.byGuid.delete(msg.tempGuid);
    if (c.byGuid.has(msg.guid)) c.msgs.splice(i, 1);
    else c.msgs[i] = msg;
  } else if (c.byGuid.has(msg.guid)) {
    const old = c.byGuid.get(msg.guid);
    c.msgs[c.msgs.indexOf(old)] = { ...old, ...msg };
  } else {
    c.msgs.push(msg);
  }
  c.msgs.sort((a, b) => (a.dateCreated || 0) - (b.dateCreated || 0));
  c.byGuid = new Map(c.msgs.map((m) => [m.guid, m]));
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
    for (const m of fresh) upsert(c, m);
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
  $("conv-header").replaceChildren(
    h("div", { "data-tauri-drag-region": true, style: "display:flex;flex-direction:column;align-items:center;pointer-events:none" },
      h("span", { class: "title" }, chatTitle(chat)),
      h("span", { class: "subtitle" }, subtitle)),
  );
}

function bubbleFor(m, reactions) {
  const text = cleanText(m.text);
  const parts = [];
  for (const a of m.attachments || []) {
    if (a.hideAttachment) continue;
    const kind = fileKind(a);
    if (kind === "Image") {
      const w = a.width && a.height ? Math.min(320, a.width) : null;
      const style = w ? `aspect-ratio:${a.width}/${a.height};width:${w}px` : null;
      parts.push(h("div", { class: "attachment" },
        h("img", {
          src: media("att", a.guid, 640), loading: "lazy", alt: a.transferName || "", style,
          onclick: () => lightbox(a),
          // The Mac doesn't have the file (offloaded to iCloud); only the Private API can fetch it
          onerror: (e) => e.target.replaceWith(h("div", { class: "missing" },
            svg('<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5-8 8"/></svg>'),
            "Photo not on Mac")),
        })));
    } else {
      parts.push(h("div", { class: "attachment" },
        h("div", { class: "file", onclick: () => invoke("open_attachment", { guid: a.guid, name: a.transferName || "attachment" }).catch(toast) },
          svg(kind === "Video" || kind === "Audio"
            ? '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M10 8.5v7l6-3.5z"/></svg>'
            : '<svg viewBox="0 0 24 24"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/></svg>'),
          h("div", {},
            h("div", { class: "fname" }, a.transferName || kind),
            h("div", { class: "fsize" }, a.totalBytes ? `${(a.totalBytes / 1024 / 1024).toFixed(1)} MB` : kind)))));
    }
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

  const nodes = [h("div", { class: "spacer" })];
  if (!c.done) nodes.push(h("div", { class: "load-more" }, "Scroll up for earlier messages"));

  let prev = null;
  visible.forEach((m, i) => {
    const next = visible[i + 1];
    const ts = m.dateCreated || 0;
    const gap = !prev || ts - (prev.dateCreated || 0) > 60 * 60 * 1000;
    if (gap) nodes.push(stamp(ts));

    if (m.itemType) {
      nodes.push(h("div", { class: "system-line" }, systemText(m)));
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
    const sig = JSON.stringify([cls, showSender, m.text, (m.attachments || []).map((a) => a.guid), myReactions, receipt, m.error]);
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
    nodes.push(h("div", { class: "msg in typing last" }, h("div", { class: "bubble" }, h("i"), h("i"), h("i"))));
  }

  box.replaceChildren(...nodes);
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

function lightbox(a) {
  const box = h("div", { class: "lightbox", onclick: () => box.remove() },
    h("img", { src: media("att", a.guid), alt: a.transferName || "" }));
  document.body.append(box);
}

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

function settle(chatGuid, temp, result) {
  const c = convo(chatGuid);
  if (result?.guid) upsert(c, { ...result, tempGuid: temp });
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

  for (const path of files) {
    const name = path.split("/").at(-1);
    const temp = optimistic(chatGuid, { text: "", attachments: [{ guid: "local", transferName: name, mimeType: "application/octet-stream" }] });
    invoke("send_attachment", { chatGuid, path, tempGuid: temp }).then((r) => settle(chatGuid, temp, r), (e) => fail(chatGuid, temp, e));
  }
  if (text) {
    const temp = optimistic(chatGuid, { text });
    invoke("send_text", { chatGuid, text, tempGuid: temp }).then((r) => settle(chatGuid, temp, r), (e) => fail(chatGuid, temp, e));
  }
}

function renderPending() {
  $("pending-files").replaceChildren(...state.pendingFiles.map((p, i) =>
    h("div", { class: "chip" },
      h("span", {}, p.split("/").at(-1)),
      h("button", { title: "Remove", onclick: () => { state.pendingFiles.splice(i, 1); renderPending(); updateSend(); } }, "✕"))));
  updateSend();
}

function updateSend() {
  $("send").classList.toggle("ready", !!$("input").value.trim() || state.pendingFiles.length > 0);
}

function autosize() {
  const t = $("input");
  t.style.height = "auto";
  t.style.height = `${Math.min(t.scrollHeight, 140)}px`;
  updateSend();
}

$("input").addEventListener("input", autosize);
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
$("send").addEventListener("click", send);
$("attach").addEventListener("click", async () => {
  const files = await invoke("pick_files");
  state.pendingFiles.push(...files);
  renderPending();
  $("input").focus();
});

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
  if (m.isFromMe || m.itemType) return;
  if (document.hasFocus() && state.active === chatGuid) return;
  const chat = state.chatByGuid.get(chatGuid);
  const sender = nameFor(m.handle?.address);
  const title = chat && isGroup(chat) ? `${sender} · ${chatTitle(chat)}` : sender;
  invoke("notify", { title, body: previewText(m) || "New message" }).catch(() => {});
}

function onMessage(m, { isNew }) {
  const chatGuid = messageChat(m);
  if (!chatGuid) return;
  const c = convo(chatGuid);
  // Our own sends arrive twice (with and without tempGuid); a known guid is just an update
  const known = c.byGuid.has(m.guid) || (m.tempGuid && c.byGuid.has(m.tempGuid));
  upsert(c, m);
  if (!isReaction(m)) bumpChat(chatGuid, c.byGuid.get(m.guid));
  if (isNew && !known) {
    notifyFor(chatGuid, m);
    if (state.active === chatGuid && document.hasFocus()) markSeen(chatGuid, m.dateCreated);
    state.typing.delete(chatGuid);
  }
  if (state.active === chatGuid) renderMessages();
  renderChats();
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
          for (const m of page) upsert(c, m);
          renderMessages();
        }
      }
  }
});

// ── Window chrome ────────────────────────────────────────────────

document.querySelectorAll(".traffic button").forEach((b) => b.addEventListener("click", () => appWindow[b.dataset.win]()));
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
  if (e.key === "Escape") document.querySelector(".lightbox")?.remove();
  if (e.ctrlKey && e.key === "f") { e.preventDefault(); $("search").focus(); }
});
// Nothing in the window should navigate the webview
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => e.preventDefault());

// ── Connect ──────────────────────────────────────────────────────

async function start(serverUrl, password) {
  const info = await invoke("connect", { serverUrl, password: password || null });
  state.privateApi = info.privateApi;
  $("connect").hidden = true;
  $("window").hidden = false;
  await loadContacts();
  await loadChats();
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
