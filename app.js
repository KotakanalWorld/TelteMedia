// The messenger itself.
(function () {
  "use strict";
  const { cfg, sb, h, show, toast, fail, rpc, field, check, form, button, modal, avatar, fileUrl, decor, TERMS_VERSION, legalLink, agreement } = window.UI;
  const C = window.TelteCrypto;

  // Payments are made in Telegram Stars through the TelteMedia bot (the price comes from the server).
  // A link with ?paid=1 only shows a message: Premium itself is switched on by the server when the bot confirms the payment.
  let justPaid = new URLSearchParams(location.search).get("paid");  // "1" Premium, "clusters" a pack
  if (justPaid) history.replaceState(null, "", location.pathname + location.hash);

  // An invite link looks like https://site/#join=CODE. Remember it until the person is signed in.
  function takeInvite() {
    const m = /^#join=([a-f0-9]{32})$/.exec(location.hash);
    if (!m) return false;
    try { localStorage.setItem("telte-join", m[1]); } catch (e) { /* storage blocked */ }
    history.replaceState(null, "", location.pathname + location.search);
    return true;
  }
  takeInvite();

  let me, device, local, els;
  let running = false;
  let chats = [];
  let current = null;   // { id, topicId, messages: [], members: [] }
  const keyCache = new Map();  // chatId -> Map(epoch -> CryptoKey)
  const drafts = new Map();

  // ---------- badges: owner = yellow hammer, admin = red shield, verified = blue check ----------
  const badges = decor;
  // Plain text symbols (not emoji) for buttons. \uFE0E asks the system to draw them as text.
  const sym = (ch) => h("span", { class: "sym", "aria-hidden": "true" }, ch + "\uFE0E");
  const withSym = (ch, label) => [sym(ch), label];
  // Groups and channels with a checkmark (given by the team)
  let verifiedChats = new Set();
  const chatMark = (id) => verifiedChats.has(id) ? icon("verified") : null;
  let verifiedAt = 0;
  async function refreshVerified(force) {
    if (!force && Date.now() - verifiedAt < 45000) return;   // checkmarks change rarely: look every 45 seconds
    verifiedAt = Date.now();
    const next = new Set(await rpc("verified_chats"));
    const changed = next.size !== verifiedChats.size || [...next].some((id) => !verifiedChats.has(id));
    verifiedChats = next;
    if (changed) { renderList(); if (current) renderHeader(); }
  }
  const TITLES = { owner: "Owner", admin: "Admin", verified: "Verified" };
  const icon = (kind) => h("img", { class: "mark mark-" + kind, src: "badge-" + kind + ".svg", alt: TITLES[kind], title: TITLES[kind] });
  function marks(userId) {
    const b = badges.get(userId);
    return b ? ["owner", "admin", "verified"].filter((k) => b[k]).map(icon) : [];
  }
  // The Premium status emoji stands to the left of the nickname.
  function statusIcon(userId) {
    const b = badges.get(userId);
    if (b && b.status_path) return h("img", { class: "custom-emoji" + (b.status_photo ? " status-photo" : ""), src: fileUrl("premium", b.status_path), alt: "status" });
    return b && b.status ? h("span", { class: "status-emoji" }, b.status) : null;
  }
  const named = (name, userId) => [statusIcon(userId), h("span", { class: "name-text" }, name), ...marks(userId)].filter(Boolean);
  const chatLabel = (c) => c.type === "dm" && c.peer ? named(chatTitle(c), c.peer.id)
    : [h("span", { class: "name-text" }, chatTitle(c)), ...(c.type === "bot" ? [window.TelteBots.tag()] : []), ...(c.type === "group" || c.type === "channel" ? [chatMark(c.id)].filter(Boolean) : [])];
  async function refreshBadges() {
    const next = new Map((await rpc("get_badges")).map((b) => [b.id, b]));
    const changed = JSON.stringify([...next]) !== JSON.stringify([...badges]);
    if (changed) {
      badges.clear();
      for (const [id, b] of next) badges.set(id, b);
      renderList();
      if (current) { renderHeader(); renderMessages(); }
    }
  }

  const chatById = (id) => chats.find((c) => c.id === id);
  const chatTitle = (c) => c.type === "dm" ? (c.peer ? c.peer.nickname : "Deleted user") : c.type === "bot" && c.bot ? c.bot.nickname : c.name;
  const chatFace = (c) => c.type === "dm" ? (c.peer || { nickname: "?" }) : c.type === "bot" && c.bot ? c.bot : { name: c.name, avatar_path: c.avatar_path };
  // What I may do in a group or channel: the owner everything, an admin only what the owner allowed.
  const may = (chat, right) => device.can_send && (chat.role === "owner" || (chat.role === "admin" && !!(chat.rights && chat.rights[right])));
  const time = (iso) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

  // ---------- custom emoji ----------
  // Inside a message a custom emoji is stored as ⟦e:ID:name⟧, so it is encrypted together with the text.
  const TOKEN = /⟦e:([0-9a-f-]{36}):([a-z0-9_]{2,20})⟧/g;
  const emojiCache = new Map();  // id -> picture path, or null when it no longer exists
  let mine = { premium: false, emoji: [] };  // my Premium state

  const plain = (text) => text.replace(TOKEN, ":$2:");

  // ---------- attachments ----------
  // A message with a file starts with ⟦f:…⟧, a photo given as a link with ⟦l:…⟧,
  // a file kept on another service (Mega, Google Drive and so on) with ⟦w:…⟧. A caption may follow.
  const ATTACHMENT = /^⟦([flw]):([A-Za-z0-9+/=]{4,1500})⟧/;
  const pack = (kind, value, caption) => "⟦" + kind + ":" + C.b64(new TextEncoder().encode(JSON.stringify(value))) + "⟧" + (caption || "");
  const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
  const SERVICES = [["mega.nz", "Mega"], ["mega.io", "Mega"], ["drive.google.com", "Google Drive"], ["docs.google.com", "Google Docs"],
    ["dropbox.com", "Dropbox"], ["onedrive.live.com", "OneDrive"], ["1drv.ms", "OneDrive"], ["mediafire.com", "MediaFire"],
    ["disk.yandex.com", "Yandex Disk"], ["disk.yandex.ru", "Yandex Disk"]];
  // Only the exact site or its subdomain counts, so a look-alike address never gets a known name.
  const serviceName = (host) => (SERVICES.find(([d]) => host === d || host.endsWith("." + d)) || [])[1];
  function webLink(value) {
    let url;
    try { url = new URL(value.trim()); } catch (e) { throw new Error("This is not a link"); }
    if (url.protocol !== "https:") throw new Error("The link must start with https://");
    if (url.href.length > 700) throw new Error("This link is too long");
    return url.href;
  }
  function attachment(text) {
    const m = ATTACHMENT.exec(text || "");
    if (!m) return null;
    try {
      const v = JSON.parse(new TextDecoder().decode(C.unb64(m[2])));
      const caption = text.slice(m[0].length);
      if (m[1] === "l") {
        const url = new URL(v.url);
        return url.protocol === "https:" ? { link: url.href, host: url.hostname, caption } : null;
      }
      if (m[1] === "w") {
        const url = new URL(v.url);
        if (url.protocol !== "https:") return null;
        const service = serviceName(url.hostname);
        return { web: url.href, host: url.hostname, service, name: String(v.name || "").slice(0, 80) || "File on " + (service || url.hostname), caption };
      }
      if (!/^[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(v.path) || typeof v.key !== "string") return null;
      const name = String(v.name || "file").slice(0, 100);
      return { path: v.path, key: v.key, name, size: Number(v.size) || 0, type: IMAGE_TYPES.test(v.type) ? v.type : "application/octet-stream", caption };
    } catch (e) { return null; }
  }
  const sizeText = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";

  const blobs = new Map();  // path -> Promise of a local address of the decrypted file
  const shownLinks = new Set();
  function localFile(a) {
    if (!blobs.has(a.path)) {
      const job = (async () => {
        const { data, error } = await sb.storage.from("files").download(a.path);
        if (error) throw new Error("This file is no longer available");
        const bytes = await C.decryptFile(await data.arrayBuffer(), a.key);
        // Anything that is not a picture is only ever saved to disk, never opened as a page.
        return URL.createObjectURL(new Blob([bytes], { type: a.type }));
      })();
      job.catch(() => blobs.delete(a.path));
      blobs.set(a.path, job);
    }
    return blobs.get(a.path);
  }
  function saveFile(url, name) {
    const link = h("a", { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
  }
  function picture(url, alt, more) {
    const box = els.messages;
    return h("img", { class: "photo", src: url, alt, ...(more || {}), onload: (e) => {
      // Follows the new height only for someone who was at the end before the picture appeared.
      if (box.scrollHeight - box.scrollTop - box.clientHeight - e.target.offsetHeight < 80) box.scrollTop = box.scrollHeight;
    } });
  }
  function attachmentNode(a) {
    const holder = h("div", { class: "attachment" });
    if (a.web) {
      // The real address is always shown, whatever name the sender typed.
      holder.append(h("a", { class: "btn file-link", href: a.web, target: "_blank", rel: "noopener noreferrer nofollow", referrerpolicy: "no-referrer" },
        h("span", {}, "📎 " + a.name), h("small", {}, (a.service ? a.service + " · " : "") + a.host + " ↗")));
      return holder;
    }
    if (a.link) {
      const reveal = () => {
        shownLinks.add(a.link);
        holder.replaceChildren(h("a", { href: a.link, target: "_blank", rel: "noopener noreferrer nofollow" },
          picture(a.link, "Photo from " + a.host, { referrerpolicy: "no-referrer" })));
      };
      if (shownLinks.has(a.link)) reveal();
      else holder.append(button("🖼 Show photo from " + a.host, reveal), h("small", {}, "The site that stores it will see your IP address."));
      return holder;
    }
    const isImage = a.type !== "application/octet-stream";
    const showImage = async () => {
      const url = await localFile(a);
      holder.replaceChildren(h("button", { type: "button", class: "photo-btn", "aria-label": "Save " + a.name, onclick: () => saveFile(url, a.name) }, picture(url, a.name)));
    };
    const failed = (e) => { holder.dataset.failed = "1"; holder.replaceChildren(h("small", { class: "locked" }, e.message)); };
    // Small pictures open by themselves; bigger ones wait for a tap, which saves traffic.
    if (isImage && (blobs.has(a.path) || a.size <= 3 * 1048576)) {
      holder.append(h("small", {}, "Loading photo…"));
      showImage().catch(failed);
    } else {
      holder.append(button((isImage ? "🖼 " : "📎 ") + a.name + " · " + sizeText(a.size), async () => {
        try {
          if (isImage) await showImage();
          else saveFile(await localFile(a), a.name);
        } catch (e) { failed(e); }
      }, "file-btn"));
    }
    return holder;
  }
  // slot: leaves an empty place for the file, so that the message list can put the already loaded one there.
  function content(text, slot) {
    const a = attachment(text);
    if (!a) return rich(text);
    return [slot ? h("div", { class: "attachment-slot" }) : attachmentNode(a), a.caption ? h("div", {}, rich(a.caption)) : null];
  }
  let shownFiles = new Map();  // message id and text -> its picture or file on screen
  const summary = (text) => {
    const gift = window.TelteGifts && window.TelteGifts.parse(text);
    if (gift) return "Gift: " + gift.name;
    const a = attachment(text);
    if (!a) return plain(text);
    if (a.web) return "📎 " + a.name;
    return (a.link || a.type !== "application/octet-stream" ? "🖼 " + (a.caption ? plain(a.caption) : "Photo") : "📎 " + a.name);
  };
  const withTokens = (text) => text.replace(/:([a-z0-9_]{2,20}):/g, (all, name) => {
    const e = mine.premium && (mine.emoji.find((x) => x.name === name) || (mine.shared || []).find((x) => x.name === name));
    return e ? "⟦e:" + e.id + ":" + name + "⟧" : all;
  });

  function rich(text) {
    const parts = [];
    let last = 0;
    for (const m of text.matchAll(TOKEN)) {
      parts.push(text.slice(last, m.index));
      const path = emojiCache.get(m[1]);
      parts.push(path ? h("img", { class: "custom-emoji", src: fileUrl("premium", path), alt: ":" + m[2] + ":", title: ":" + m[2] + ":" }) : ":" + m[2] + ":");
      last = m.index + m[0].length;
    }
    parts.push(text.slice(last));
    return parts;
  }

  async function loadEmoji(list) {
    const ids = [...new Set(list.flatMap((m) => [...(m.text || "").matchAll(TOKEN)].map((x) => x[1])))].filter((id) => !emojiCache.has(id)).slice(0, 100);
    if (!ids.length) return;
    const found = await rpc("get_emoji", { p_ids: ids });
    for (const id of ids) emojiCache.set(id, (found.find((e) => e.id === id) || {}).path || null);
  }

  // ---------- encryption ----------
  async function loadKeys(chatId) {
    const rows = await rpc("get_chat_keys", { p_chat: chatId });
    const map = keyCache.get(chatId) || new Map();
    for (const r of rows) {
      if (map.has(r.epoch)) continue;
      try {
        map.set(r.epoch, await C.unwrapChatKey(local.identity, r.wrapper_public, r.wrapped, chatId, r.epoch, me.id));
      } catch (e) { console.warn("Cannot open chat key", r.epoch, e); }
    }
    keyCache.set(chatId, map);
    return map;
  }

  // Warn when someone's security key differs from the one seen before.
  function watchKeys(members) {
    for (const m of members) {
      if (!m.public_key || m.id === me.id) continue;
      const name = "telte-key:" + me.id + ":" + m.id;
      try {
        const old = localStorage.getItem(name);
        if (old && old !== m.public_key) toast("Security key of @" + m.username + " changed. Compare safety codes if unsure.", "error");
        localStorage.setItem(name, m.public_key);
      } catch (e) { /* storage blocked: skip the warning */ }
    }
  }

  async function rotate(chatId) {
    const chat = chatById(chatId);
    const members = await rpc("get_members", { p_chat: chatId });
    const missing = members.filter((m) => !m.public_key);
    if (missing.length) throw new Error("Waiting for @" + missing[0].username + " to finish setting up encryption");
    watchKeys(members);
    const epoch = chat.key_epoch + 1;
    const keys = await C.wrapChatKeys(local.identity, chatId, epoch, members);
    await rpc("rotate_chat_key", { p_chat: chatId, p_epoch: epoch, p_wrapper_public: me.public_key, p_keys: keys });
  }


  // People who joined a group later get the old keys from the members who have them, so they can read what was written
  // before them, unless an owner or admin hid the history. Only a member who holds those keys can pass them on.
  const sharedAt = new Map();
  async function shareHistory(chatId) {
    const chat = chatById(chatId);
    if (!chat || chat.type !== "group") return;
    if (Date.now() - (sharedAt.get(chatId) || 0) < 20000) return;
    sharedAt.set(chatId, Date.now());
    const todo = await rpc("keys_to_grant", { p_chat: chatId });
    if (!todo.length) return;
    const mine = new Map((await rpc("get_chat_keys", { p_chat: chatId })).map((r) => [r.epoch, r]));
    for (const t of todo) {
      const keys = [];
      for (const epoch of t.epochs) {
        const r = mine.get(epoch);
        if (!r) continue;
        try { keys.push({ epoch, wrapped: await C.rewrapChatKey(local.identity, r.wrapper_public, r.wrapped, chatId, epoch, me.id, t) }); }
        catch (e) { console.warn("Cannot pass on a chat key", epoch, e); }
      }
      if (keys.length) await rpc("grant_keys", { p_chat: chatId, p_user: t.user_id, p_public: t.public_key, p_keys: keys });
    }
  }

  // Phones: the keyboard covers part of the page. The app is made exactly as tall as the visible part,
  // and when the end of the chat was in view it stays in view while the keyboard opens and closes.
  function watchKeyboard() {
    const vv = window.visualViewport;
    if (!vv) return;
    let stuck = true;
    els.messages.addEventListener("scroll", () => { stuck = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 80; }, { passive: true });
    const fit = () => {
      document.documentElement.style.setProperty("--vvh", Math.round(vv.height) + "px");
      if (vv.offsetTop > 0) window.scrollTo(0, 0);       // the page itself must not slide up
      if (stuck) {
        const down = () => { els.messages.scrollTop = els.messages.scrollHeight; };
        down(); requestAnimationFrame(down); setTimeout(down, 120); setTimeout(down, 320);
      }
    };
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    fit();
  }

  // Sends a new message, or replaces the text of an existing one when extra.edit is set.
  async function sendText(chatId, topicId, text, extra) {
    const { reply, edit, file } = extra || {};
    const deliver = async (body, iv, epoch) => {
      if (edit) return rpc("edit_message", { p_message: edit, p_body: body, p_iv: iv, p_epoch: epoch });
      const args = { p_chat: chatId, p_topic: topicId, p_body: body, p_iv: iv, p_epoch: epoch, p_reply: reply || null };
      return announce(file ? await rpc("send_file", { ...args, p_path: file }) : await rpc("send_message", args));
    };
    // Tells the other members. A failure here must not look like a failed message.
    const announce = (id) => { window.TelteAuth.callFunction("tasks", { action: "message", message: Number(id) }).catch(console.warn); return id; };
    // Messages to bots are not encrypted: the bot's own server has to read them.
    if (!edit) {
      const first = chatById(chatId);
      if (first.type === "bot") return rpc("send_bot_chat", { p_chat: chatId, p_body: text, p_reply: reply || null });
      const to = !file && window.TelteBots.target(first, text);
      if (to) {
        if (to.several) throw new Error("Several bots know /" + to.name + ". Write /" + to.name + "@" + to.several[0]);
        if (to.currency) return announce(await rpc("currency_command", { p_chat: chatId, p_topic: topicId, p_body: text }));
        return announce(await rpc("send_command", { p_chat: chatId, p_topic: topicId, p_bot: to.bot.id, p_body: text, p_reply: reply || null }));
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        let chat = chatById(chatId);
        if (chat.type === "channel") return await deliver(text, null, null);
        if (chat.needs_rekey) { await rotate(chatId); await refreshChats(); chat = chatById(chatId); }
        let key = (keyCache.get(chatId) || new Map()).get(chat.key_epoch);
        if (!key) key = (await loadKeys(chatId)).get(chat.key_epoch);
        if (!key) throw new Error("Encryption key is not available yet");
        const sealed = await C.encryptMessage(key, text, { chatId, topicId, senderId: me.id, epoch: chat.key_epoch });
        return await deliver(sealed.body, sealed.iv, chat.key_epoch);
      } catch (e) {
        if (attempt >= 2 || !e.message.includes("STALE_KEY")) {
          if (e.message.includes("STALE_KEY")) throw new Error("Chat keys changed. Try sending again.");
          throw e;
        }
        await refreshChats();
        if (!chatById(chatId)) throw new Error("You are no longer in this chat");
      }
    }
  }

  async function readable(chat, rows) {
    let keys = keyCache.get(chat.id) || new Map();
    const parts = rows.flatMap((m) => m.reply ? [m, m.reply] : [m]);
    const sealed = chat.type !== "channel" && chat.type !== "bot";
    if (sealed && parts.some((m) => !m.plain && !keys.has(m.epoch))) keys = await loadKeys(chat.id);
    const open = async (m) => {
      if (!sealed || m.plain) return { ...m, text: m.body };
      const key = keys.get(m.epoch);
      if (!key || !m.iv) return { ...m, locked: "Encrypted before you had access" };
      try {
        return { ...m, text: await C.decryptMessage(key, m.body, m.iv, { chatId: chat.id, topicId: m.topic_id, senderId: m.sender_id, epoch: m.epoch }) };
      } catch (e) {
        return { ...m, locked: "This message could not be verified" };
      }
    };
    const list = await Promise.all(rows.map(async (m) => ({ ...(await open(m)), reply: m.reply ? await open(m.reply) : null })));
    await loadEmoji(list).catch(console.warn);
    return list;
  }

  // ---------- data ----------
  let chatsJob = null;
  let topicPics = new Map();   // topic id -> picture path of a picture emoji
  function refreshChats() {
    if (!device.can_view) {
      chats = [];
      if (current) closeChat(); else renderList();
      return Promise.resolve();
    }
    chatsJob = chatsJob || rpc("get_chats").then(async (list) => {
      const pics = list.some((c) => c.type === "group" && c.topics && c.topics.length) ? await rpc("topic_emoji").catch(() => []) : [];
      chats = list;
      topicPics = new Map(pics.map((x) => [x.topic, x.path]));
      renderList();
      if (current && !chatById(current.id)) closeChat();
      else if (current) { renderHeader(); renderComposerState(); }
    }).finally(() => { chatsJob = null; });
    return chatsJob;
  }

  let messageJob = Promise.resolve();
  function refreshMessages(forceBottom) {
    messageJob = messageJob.then(async () => {
      const view = current;
      if (!view) return;
      const chat = chatById(view.id);
      if (!chat) return;
      const rows = await rpc("get_messages", { p_chat: view.id, p_topic: view.topicId });
      const list = await readable(chat, rows);
      if (current !== view) return;
      // Anything inside the newest page that the server no longer returns was deleted.
      const from = rows.length === 50 ? rows[0].id : 0;
      const gone = view.messages.filter((m) => m.id >= from && !list.some((x) => x.id === m.id)).map((m) => m.id);
      dropMessages(view, gone);
      const byId = new Map(view.messages.map((m) => [m.id, m]));
      for (const m of list) byId.set(m.id, m);
      if (!view.loaded) view.more = rows.length === 50;
      view.loaded = true;
      view.messages = [...byId.values()].sort((a, b) => a.id - b.id);
      renderMessages(forceBottom);
      if (device.can_send && !document.hidden && chat.unread > 0) {
        await rpc("mark_read", { p_chat: view.id });
        chat.unread = 0;
        renderList();
      }
    }).catch(fail);
    return messageJob;
  }

  async function loadOlder() {
    const view = current;
    const rows = await rpc("get_messages", { p_chat: view.id, p_topic: view.topicId, p_before: view.messages[0].id });
    const list = await readable(chatById(view.id), rows);
    if (current !== view) return;
    view.more = rows.length === 50;
    view.messages = [...list, ...view.messages];
    const fromBottom = els.messages.scrollHeight - els.messages.scrollTop;
    renderMessages();
    els.messages.scrollTop = els.messages.scrollHeight - fromBottom;
  }

  function dropMessages(view, ids) {
    if (!ids.length) return;
    view.messages = view.messages.filter((m) => !ids.includes(m.id));
    for (const m of view.messages) if (ids.includes(m.reply_to)) m.reply = null;
    if (view.reply && ids.includes(view.reply.id)) view.reply = null;
    if (view.edit && ids.includes(view.edit.id)) stopEditing(view);
    renderContext();
  }

  // Brings edits, reactions and deletions to messages that are already on screen.
  async function syncMessages(ids) {
    const view = current;
    const chat = view && chatById(view.id);
    if (!chat) return;
    const wanted = ids.filter((id) => view.messages.some((m) => m.id === id)).slice(-200);
    if (!wanted.length) return;
    const list = await readable(chat, await rpc("get_updates", { p_chat: view.id, p_ids: wanted }));
    if (current !== view) return;
    const fresh = new Map(list.map((m) => [m.id, m]));
    dropMessages(view, wanted.filter((id) => !fresh.has(id)));
    view.messages = view.messages.map((m) => fresh.get(m.id) || m);
    for (const m of view.messages) if (fresh.has(m.reply_to)) m.reply = fresh.get(m.reply_to);
    renderMessages();
  }

  async function refreshMembers() {
    const view = current;
    if (!view) return;
    const members = await rpc("get_members", { p_chat: view.id });
    if (current !== view) return;
    view.members = members;
    watchKeys(members);
    renderHeader();
    renderMessages();
  }

  // ---------- rendering ----------
  // ---------- search ----------
  let query = "", found = null, searchTimer = null, searchNo = 0;
  function onSearch() {
    query = els.search.value.trim().toLowerCase().replace(/^@/, "");
    found = null;
    renderList();
    clearTimeout(searchTimer);
    const no = ++searchNo;
    if (query.length < 2 || !device.can_view) return;
    searchTimer = setTimeout(async () => {
      try {
        const [result, bots] = await Promise.all([rpc("search_all", { p_query: query }), rpc("search_bots", { p_query: query })]);
        result.bots = bots;
        if (no !== searchNo) return;
        found = result;
        renderList();
      } catch (e) { fail(e); }
    }, 350);
  }
  function clearSearch() {
    els.search.value = "";
    onSearch();
  }
  const result = (face, title, sub, onclick) => h("button", { type: "button", class: "chat-item", onclick },
    h("div", { class: "face" }, avatar(face)), h("div", { class: "grow" }, h("strong", { class: "name" }, title), h("small", {}, sub)));

  function searchNodes() {
    const mine = chats.filter((c) => [chatTitle(c), c.handle, c.peer && c.peer.username, c.bot && c.bot.username].some((t) => t && t.toLowerCase().includes(query)));
    const nodes = [];
    if (mine.length) nodes.push(h("div", { class: "section" }, "Your chats"), ...mine.map(chatItem));
    if (found) {
      const people = found.users.filter((u) => !chats.some((c) => c.peer && c.peer.id === u.id));
      const channels = found.channels.filter((n) => !chats.some((c) => c.id === n.id));
      if (people.length) nodes.push(h("div", { class: "section" }, "People"), ...people.map((u) =>
        result(u, named(u.nickname, u.id), "@" + u.username, () => personCard(u.id).catch(fail))));
      const bots = found.bots.filter((b) => !chats.some((c) => c.bot && c.bot.id === b.id));
      if (bots.length) nodes.push(h("div", { class: "section" }, "Bots"), ...bots.map((b) =>
        result(b, [h("span", { class: "name-text" }, b.nickname), window.TelteBots.tag()], "@" + b.username, () => showBot(b.username).catch(fail))));
      if (channels.length) nodes.push(h("div", { class: "section" }, "Groups and channels"), ...channels.map((n) =>
        result(n, [h("span", { class: "name-text" }, n.name), chatMark(n.id)].filter(Boolean), (n.type === "group" ? "Group" : "Channel") + " · @" + n.handle + (device.can_send ? " · tap to join" : ""), async () => {
          try {
            if (!device.can_send) throw new Error("This device is read-only");
            const id = await rpc("join_public", { p_handle: n.handle });
            clearSearch();
            await refreshChats();
            await openChat(id);
          } catch (e) { fail(e); }
        })));
    }
    if (!nodes.length) nodes.push(h("p", { class: "empty" }, query.length < 2 ? "Type at least 2 characters" : found ? "Nothing found" : "Searching…"));
    return nodes;
  }

  // ---------- bots ----------
  async function openBot(username) {
    if (!device.can_send) throw new Error("This device is read-only");
    const id = await rpc("open_bot", { p_username: username });
    clearSearch();
    await refreshChats();
    await openChat(id);
  }
  const showBot = (username) => window.TelteBots.botCard(username, (d) => {
    const chat = chats.find((c) => c.bot && c.bot.username === username);
    const here = chat && current && current.id === chat.id;
    return [
      !here && device.can_send ? button("Open chat", async () => { d.close(); await openBot(username); }, "primary wide") : null,
      chat && device.can_send ? button("Delete this chat", async () => {
        if (!confirm("Delete the chat with this bot?")) return;
        await rpc("leave_chat", { p_chat: chat.id });
        d.close();
        if (current && current.id === chat.id) closeChat();
        await refreshChats();
      }, "danger wide") : null,
    ];
  });
  const botContext = () => ({
    device: () => device, chat: (id) => chatById(id), refreshChats, openBot, picturePicker, mayWrite: (chat) => canWrite(chat),
    command: async (chatId, text) => {
      const chat = chatById(chatId);
      const topic = current && current.id === chatId ? current.topicId : chat.topics[0].id;
      const id = await rpc("currency_command", { p_chat: chatId, p_topic: topic, p_body: text });
      window.TelteAuth.callFunction("tasks", { action: "message", message: Number(id) }).catch(console.warn);
      if (current && current.id === chatId) await refreshMessages(true);
    },
  });

  // Chats pinned to the top on this device only. Nothing is sent to the server.
  const pinsName = () => "telte-pins:" + me.id;
  function localPins() {
    try { const list = JSON.parse(localStorage.getItem(pinsName())); return Array.isArray(list) ? list : []; } catch (e) { return []; }
  }
  function toggleLocalPin(id) {
    const list = localPins();
    const next = list.includes(id) ? list.filter((x) => x !== id) : [id, ...list];
    try { localStorage.setItem(pinsName(), JSON.stringify(next)); } catch (e) { throw new Error("This browser blocks saving on the device"); }
    renderList();
  }
  function sorted(list) {
    const pins = localPins();
    const place = (c) => { const i = pins.indexOf(c.id); return i < 0 ? pins.length : i; };
    return [...list].sort((a, b) => place(a) - place(b));
  }

  function chatOptions() {
    const chat = current && chatById(current.id);
    if (!chat) return;
    const d = modal("Chat options");
    d.body.append(
      chat.type === "dm" ? button(withSym("▨", "Chat background"), () => { d.close(); backgroundSettings(chat); }, "wide") : null,
      chat.type === "dm" ? button(withSym("⌗", "Safety code"), async () => {
        const other = current.members.find((x) => x.id !== me.id);
        d.close();
        if (!other || !other.public_key) return toast("No key to show yet", "error");
        modal("Safety code", h("p", { class: "info" }, h("small", {}, "Your code"), await C.fingerprint(me.public_key)),
          h("p", { class: "info" }, h("small", {}, "Code of @" + other.username), await C.fingerprint(other.public_key)),
          h("small", {}, "Ask the other person to open the same screen. If your code and theirs match on both sides, nobody has swapped the keys."));
      }, "wide") : null,
      button(withSym("⚑", localPins().includes(chat.id) ? "Unpin on this device" : "Pin on this device"), () => { toggleLocalPin(chat.id); d.close(); }, "wide"),
      button(withSym("♪", chat.muted ? "Turn notifications on" : "Turn notifications off"), async () => {
        await rpc("set_chat_mute", { p_chat: chat.id, p_on: !chat.muted });
        d.close();
        toast(chat.muted ? "Notifications for this chat are on" : "Notifications for this chat are off");
        await refreshChats();
      }, "wide"),
      h("small", {}, "Pins are saved only on this device. Muting works on all your devices."));
  }

  // ---------- login codes (shown on the owner device) ----------
  let notices = [], codeSender = null, seenCodes = new Set();
  async function refreshNotices() {
    if (!device.is_owner || !device.can_view) { if (notices.length) { notices = []; renderList(); } return; }
    const next = await rpc("login_notices");
    if (next.length && !codeSender) codeSender = (await rpc("login_code_state")).sender;
    if (next.some((n) => !seenCodes.has(n.code + n.device_id))) toast("A new sign-in needs your code. Open “Login code” above the chats.");
    seenCodes = new Set(next.map((n) => n.code + n.device_id));
    const changed = JSON.stringify(next) !== JSON.stringify(notices);
    notices = next;
    if (changed) renderList();
  }
  const sender = () => codeSender || { nickname: "TelteMedia security", username: null };
  function noticeItem() {
    return h("button", { type: "button", class: "chat-item notice", onclick: showNotices },
      h("div", { class: "face" }, avatar(sender())),
      h("div", { class: "grow" }, h("strong", { class: "name" }, sender().nickname), h("small", {}, "Login code")),
      h("span", { class: "badge" }, notices.length));
  }
  function showNotices() {
    const d = modal("Login code", notices.map((n) => h("section", { class: "device" },
      h("strong", {}, sender().username ? "@" + sender().username : sender().nickname),
      h("p", {}, "Someone is signing in on: " + n.device + " · " + time(n.created_at)),
      h("p", { class: "login-code" }, n.code),
      h("p", { class: "warn" }, "Never send this code to anyone. TelteMedia staff will never ask for it. If this is not you, reject the device and change your password."),
      button("This is not me: reject", async () => {
        await rpc("revoke_device", { p_device: n.device_id });
        d.close();
        toast("Rejected. Change your password in Security.");
        await refreshNotices();
      }, "danger wide"))));
  }

  function renderList() {
    if (!device.can_view) return els.list.replaceChildren(h("p", { class: "empty" }, "This device is not allowed to view chats."));
    if (query) return els.list.replaceChildren(...searchNodes());
    els.list.replaceChildren(...(notices.length ? [noticeItem()] : []),
      ...(chats.length ? sorted(chats).map(chatItem) : [h("p", { class: "empty" }, "No chats yet. Press + to start one.")]));
  }

  function chatItem(c) {
    return h("button", {
      type: "button", class: "chat-item" + (current && current.id === c.id ? " active" : ""), onclick: () => openChat(c.id),
    },
      h("div", { class: "face" }, avatar(chatFace(c)), c.peer && c.peer.online ? h("i", { class: "dot" }) : null),
      h("div", { class: "grow" }, h("strong", { class: "name" }, chatLabel(c)),
        h("small", {}, c.type === "bot" ? "Bot · @" + (c.bot ? c.bot.username : "") : c.type === "dm" ? "@" + (c.peer ? c.peer.username : "") : c.type === "group" ? (c.handle ? "Group · @" + c.handle : "Private group") : "Channel · @" + c.handle)),
      localPins().includes(c.id) ? h("span", { class: "mini", title: "Pinned on this device" }, sym("⚑")) : null,
      c.muted ? h("span", { class: "mini", title: "Notifications are off" }, sym("∅")) : null,
      c.unread && !(current && current.id === c.id) ? h("span", { class: "badge" }, c.unread > 99 ? "99+" : c.unread) : null);
  }

  function subtitle(chat) {
    if (chat.type === "bot") return "Bot · not end-to-end encrypted";
    if (chat.type === "dm") return (chat.peer && chat.peer.online ? "online" : "offline") + " · end-to-end encrypted";
    if (chat.type === "group") return (current.members.length || "…") + " members · end-to-end encrypted";
    return "Channel · @" + chat.handle + " · not end-to-end encrypted";
  }

  function renderHeader() {
    const chat = current && chatById(current.id);
    if (!chat) return;
    els.header.replaceChildren(
      h("button", { type: "button", class: "icon-btn back", "aria-label": "Back", onclick: closeChat }, "‹"),
      h("button", { type: "button", class: "who", onclick: () => chatInfo().catch(fail) }, avatar(chatFace(chat), "small"),
        h("div", {}, h("strong", { class: "name" }, chatLabel(chat)), h("small", {}, subtitle(chat)))),
      ...(chat.currency ? [h("button", { type: "button", class: "coin-chip", title: "Your balance in this group",
        onclick: () => window.TelteBots.currency(botContext(), chat.id).catch(fail) }, "💰 " + chat.currency.mine + " " + chat.currency.name)] : []),
      h("button", { type: "button", class: "icon-btn options", "aria-label": "Chat options", onclick: chatOptions }, "⋮"));
    els.chat.className = "chat" + (chat.type === "dm" || chat.type === "bot" ? "" : " accent-" + chat.color + " wall-" + chat.wallpaper);
    els.topics.hidden = chat.type !== "group";
    if (chat.type === "group") {
      els.topics.replaceChildren(
        ...chat.topics.map((t) => h("span", { class: "topic-wrap" }, h("button", {
          type: "button", class: "topic" + (t.id === current.topicId ? " active" : ""), onclick: () => openChat(chat.id, t.id),
        }, topicPics.has(t.id) ? h("img", { class: "custom-emoji", src: fileUrl("premium", topicPics.get(t.id)), alt: "" }) : (t.emoji || "#"), " " + t.name + (t.post_admins ? " 🔒" : "")),
          may(chat, "topics") ? h("button", { type: "button", class: "topic-edit", "aria-label": "Edit topic " + t.name, title: "Edit topic", onclick: () => editTopic(t) }, sym("✎")) : null)),
        ...(may(chat, "topics") ? [h("button", { type: "button", class: "topic add", onclick: () => editTopic() }, "+ Topic")] : []));
    }
    renderPins();
    applyBackground(chat);
  }

  // ---------- private chat backgrounds: kept only on this device, one per chat ----------
  // Settings (small) sit in localStorage, the picture itself in IndexedDB. Nothing is sent to the server.
  const BG_KEY = "telte-bg:";
  const bgRead = (id) => { try { return JSON.parse(localStorage.getItem(BG_KEY + id)) || null; } catch (e) { return null; } };
  const bgWrite = (id, value) => {
    try { if (value) localStorage.setItem(BG_KEY + id, JSON.stringify(value)); else localStorage.removeItem(BG_KEY + id); return true; } catch (e) { return false; }
  };
  const bgDb = () => new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error("This browser cannot keep pictures"));
    const req = indexedDB.open("telte-local", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("bg");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Could not open the local storage"));
  });
  const bgStore = async (mode, run) => {
    const db = await bgDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("bg", mode);
      const req = run(tx.objectStore("bg"));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error || new Error("Could not save the picture")); };
    });
  };
  const bgPicture = (id) => bgStore("readonly", (s) => s.get(id)).catch(() => null);
  let bgUrl = null, bgJob = 0, bgShown = "";
  const HEX = /^#[0-9a-fA-F]{6}$/;
  async function applyBackground(chat, force) {
    const box = els.messages;
    const setting = chat && chat.type === "dm" ? bgRead(chat.id) : null;
    const usable = setting && (setting.kind === "image" || (setting.kind === "gradient" && mine && mine.premium && (setting.colors || []).every((c) => HEX.test(c))));
    const signature = usable ? chat.id + JSON.stringify(setting) : "";
    if (!force && signature === bgShown) return;
    bgShown = signature;
    const job = ++bgJob;
    box.classList.remove("local-image", "local-gradient", "local-moving");
    box.style.removeProperty("--bg-image");
    for (const k of ["--bg-a", "--bg-b", "--bg-c"]) box.style.removeProperty(k);
    if (!usable) return;
    if (setting.kind === "gradient") {
      setting.colors.forEach((c, i) => box.style.setProperty(["--bg-a", "--bg-b", "--bg-c"][i], c));
      box.classList.add("local-gradient");
      if (setting.moving) box.classList.add("local-moving");
      return;
    }
    const blob = await bgPicture(chat.id);
    if (job !== bgJob || !blob) return;
    if (bgUrl) URL.revokeObjectURL(bgUrl);
    bgUrl = URL.createObjectURL(blob);
    box.style.setProperty("--bg-image", 'url("' + bgUrl + '")');
    box.classList.add("local-image");
  }
  // A picture is redrawn smaller (this also removes hidden data) and kept as a JPEG.
  async function localPicture(file) {
    if (!file) throw new Error("Choose a picture");
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error("Use a PNG, JPEG or WebP picture");
    if (file.size > 15 * 1024 * 1024) throw new Error("The picture is too big (up to 15 MB)");
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (bitmap.close) bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    if (!blob) throw new Error("Could not read this picture");
    return blob;
  }
  function backgroundSettings(chat) {
    const saved = bgRead(chat.id) || {};
    const file = fileInput("Picture (PNG, JPEG or WebP)", "image/png,image/jpeg,image/webp");
    const colors = saved.kind === "gradient" && saved.colors ? saved.colors : ["#3b2a8c", "#0f6fb8", "#12a38a"];
    const swatch = (i) => h("label", { class: "swatch" }, h("input", { type: "color", name: "c" + i, value: colors[i] }), h("span", {}, "Colour " + (i + 1)));
    const done = async (text) => { d.close(); await applyBackground(chat, true); toast(text); };
    const d = modal("Chat background",
      h("small", {}, "Saved only on this device, only for this chat. The other person does not see it."),
      form([file.el], "Use this picture", async () => {
        const blob = await localPicture(file.input.files[0]);
        await bgStore("readwrite", (s) => s.put(blob, chat.id));
        if (!bgWrite(chat.id, { kind: "image" })) throw new Error("Your browser blocks local storage");
        await done("Background saved");
      }),
      mine.premium
        ? form([h("div", { class: "row" }, swatch(0), swatch(1), swatch(2)), check("Moving colours", "moving", !!saved.moving)], "Use these colours", async (v) => {
          const picked = [v.c0, v.c1, v.c2].map((c) => String(c || "").toLowerCase());
          if (!picked.every((c) => HEX.test(c))) throw new Error("Pick three colours");
          if (!bgWrite(chat.id, { kind: "gradient", colors: picked, moving: !!v.moving })) throw new Error("Your browser blocks local storage");
          await done("Background saved");
        })
        : h("p", { class: "info" }, h("small", {}, "Premium"), "Colour gradients that flow and shimmer are for Premium people.",
          button(withSym("★", "See Premium"), () => { d.close(); premiumScreen(); }, "wide")),
      (saved.kind ? button(withSym("✕", "Remove background"), async () => {
        bgWrite(chat.id, null);
        await bgStore("readwrite", (s) => s.delete(chat.id)).catch(() => {});
        await done("Background removed");
      }, "danger wide") : null));
  }

  // ---------- pinned messages ----------
  async function refreshPins() {
    const view = current;
    const chat = view && chatById(view.id);
    if (!chat || chat.type !== "group") return;
    const list = await readable(chat, await rpc("get_pins", { p_chat: view.id, p_topic: view.topicId }));
    if (current !== view) return;
    view.pins = list;
    renderPins();
    renderMessages();
  }

  const preview = (m) => m.locked || summary(m.text).replace(/\s+/g, " ").slice(0, 120);
  function renderPins() {
    const pins = (current && current.pins) || [];
    els.pinned.hidden = !pins.length;
    if (!pins.length) return els.pinned.replaceChildren();
    els.pinned.replaceChildren(h("button", { type: "button", class: "pinned-open", onclick: showPins },
      h("strong", {}, sym("⚑"), " Pinned" + (pins.length > 1 ? " (" + pins.length + ")" : "")), h("span", {}, preview(pins[0]))));
  }

  async function setPin(id, on) {
    await rpc("pin_message", { p_message: id, p_on: on });
    await refreshPins();
  }

  function jumpTo(id) {
    const el = els.messages.querySelector('[data-id="' + Number(id) + '"]');
    if (!el) return toast("Press “Load older messages” to find it", "error");
    el.scrollIntoView({ block: "center" });
    el.classList.add("flash");
    setTimeout(() => el.classList.remove("flash"), 1500);
  }

  function showPins() {
    const view = current;
    const chat = chatById(view.id);
    const d = modal("Pinned messages", view.pins.map((m) => h("section", { class: "device" },
      h("strong", { class: "name" }, m.bot ? [m.bot.nickname, window.TelteBots.tag()] : named(m.sender_name || "Deleted user", m.sender_id)),
      h("div", { class: m.locked ? "text locked" : "text" }, m.locked || content(m.text)),
      h("small", {}, day(m.created_at) + " · " + time(m.created_at)),
      h("div", { class: "row" },
        button("Show in chat", () => { d.close(); if (current === view) jumpTo(m.id); }),
        may(chat, "pin") ? button("Unpin", async () => { await setPin(m.id, false); d.close(); if (current === view && view.pins.length) showPins(); }, "danger") : null))));
  }

  function status(chat, m) {
    if (m.sender_id !== me.id || chat.type === "channel" || chat.type === "bot") return null;
    const others = current.members.filter((x) => x.id !== me.id);
    const seen = others.filter((x) => new Date(x.last_read_at) >= new Date(m.created_at)).length;
    const label = seen === 0 ? "✓ Unread" : chat.type === "dm" ? "✓✓ Read" : "✓✓ Read by " + seen;
    return h("span", { class: "status" }, label);
  }

  const canWrite = (chat) => device.can_send && !(chat.type === "channel" && chat.role === "member")
    && !(chat.type === "group" && chat.role === "member" && chat.post_admins)
    && !topicLocked(chat);
  // A topic where only admins write (rules, news). Applies to the topic that is open now.
  const topicLocked = (chat) => {
    if (chat.type !== "group" || chat.role !== "member" || !current || current.id !== chat.id) return false;
    const t = chat.topics.find((x) => x.id === current.topicId);
    return !!(t && t.post_admins);
  };

  async function react(id, emoji) {
    await rpc("react", { p_message: id, p_emoji: emoji });
    await syncMessages([id]);
  }

  const QUICK = ["👍", "❤️", "😂", "🔥", "😮", "😢", "👎", "🎉"];

  function messageMenu(m) {
    const view = current;
    const chat = chatById(view.id);
    const mine = m.sender_id === me.id;
    const pinned = view.pins.some((x) => x.id === m.id);
    const d = modal("Message");
    const item = (label, fn, cls) => button(label, async () => { d.close(); if (current === view) await fn(); }, "wide " + (cls || ""));
    const custom = h("input", { type: "text", maxlength: "16", placeholder: "Any emoji", "aria-label": "Any emoji" });
    d.body.append(...[
      h("div", { class: "text preview" }, preview(m)),
      device.can_send ? h("div", { class: "emoji-grid" }, QUICK.map((x) => h("button", {
        type: "button", onclick: () => { d.close(); react(m.id, x).catch(fail); },
      }, x))) : null,
      device.can_send ? h("div", { class: "inline" }, custom, button("React", async () => { await react(m.id, custom.value); d.close(); })) : null,
      canWrite(chat) ? item(withSym("↩", "Reply"), () => startReply(m)) : null,
      mine && !m.plain && !m.locked && !attachment(m.text) && canWrite(chat) ? item(withSym("✎", "Edit"), () => startEditing(m)) : null,
      chat.type === "group" && may(chat, "pin") ? item(withSym("⚑", pinned ? "Unpin" : "Pin"), () => setPin(m.id, !pinned)) : null,
      !m.locked && (attachment(m.text) || { caption: m.text }).caption ? item(withSym("⎘", "Copy text"), async () => {
        await navigator.clipboard.writeText(plain((attachment(m.text) || { caption: m.text }).caption));
        toast("Copied");
      }) : null,
      device.can_send && (mine || (chat.type !== "dm" && may(chat, "delete"))) ? item(withSym("⌫", "Delete"), async () => {
        if (!confirm("Delete this message for everyone?")) return;
        await rpc("delete_message", { p_message: m.id });
        await syncMessages([m.id]);
        await Promise.all([refreshPins(), refreshChats()]);
      }, "danger") : null,
    ].filter(Boolean));
  }

  function startReply(m) {
    if (current.edit) stopEditing(current);
    current.reply = m;
    renderContext();
    els.input.focus();
  }

  function startEditing(m) {
    const view = current;
    view.draft = view.edit ? view.draft : els.input.value;
    view.reply = null;
    view.edit = m;
    els.input.value = plain(m.text);
    renderContext();
    els.input.focus();
  }

  function stopEditing(view) {
    view.edit = null;
    if (current === view) els.input.value = view.draft || "";
  }

  // The strip above the input that says what you are replying to or editing.
  function renderContext() {
    const m = current && (current.edit || current.reply);
    els.context.hidden = !m;
    if (!m) return els.context.replaceChildren();
    els.context.replaceChildren(
      h("div", { class: "grow" }, h("strong", {}, current.edit ? "Editing message" : "Reply to " + (m.sender_id === me.id ? "yourself" : (m.bot && m.bot.nickname) || m.sender_name || "message")),
        h("span", {}, preview(m))),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Cancel", onclick: () => {
        if (current.edit) stopEditing(current);
        current.reply = null;
        renderContext();
      } }, "✕"));
  }

  function renderMessages(forceBottom) {
    const chat = current && chatById(current.id);
    if (!chat) return;
    const box = els.messages;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    const nodes = [];
    const pinned = new Set(current.pins.map((m) => m.id));
    if (current.more) nodes.push(button("Load older messages", loadOlder, "older"));
    let lastDay = "";
    for (const m of current.messages) {
      const d = day(m.created_at);
      if (d !== lastDay) nodes.push(h("div", { class: "day" }, d));
      lastDay = d;
      const mine = m.sender_id === me.id;
      const bubble = h("div", { class: "bubble" + (mine && chat.type !== "channel" ? " mine" : ""), "data-id": String(m.id) },
        chat.type === "group" && m.bot ? h("button", {
          type: "button", class: "sender", disabled: !m.bot.username, onclick: () => showBot(m.bot.username).catch(fail),
        }, h("span", { class: "name-text" }, m.bot.nickname), window.TelteBots.tag()) : null,
        chat.type === "group" && !mine && !m.bot ? h("button", {
          type: "button", class: "sender", disabled: !m.sender_id, onclick: () => personCard(m.sender_id).catch(fail),
        }, named(m.sender_name || "Deleted user", m.sender_id), titleChip(m.sender_title, m.sender_color)) : null,
        m.reply_to ? h("button", { type: "button", class: "quote", onclick: () => jumpTo(m.reply_to) },
          m.reply ? [h("strong", {}, m.reply.sender_name || "Message"), h("span", {}, preview(m.reply))] : h("span", {}, "Deleted message")) : null,
        (chat.type === "dm" && m.plain && !m.locked && window.TelteGifts.parse(m.text))
          ? window.TelteGifts.bubble(window.TelteGifts.parse(m.text))
          : h("div", { class: m.locked ? "text locked" : "text" }, m.locked || content(m.text, true)),
        m.reactions.length ? h("div", { class: "reactions" }, m.reactions.map((r) => h("button", {
          type: "button", class: "reaction" + (r.mine ? " on" : ""), disabled: !device.can_send, onclick: () => react(m.id, r.emoji).catch(fail),
        }, r.emoji + " " + r.count))) : null,
        h("div", { class: "meta" },
          h("button", { type: "button", class: "more-btn", "aria-label": "Message actions", onclick: () => messageMenu(m) }, "⋯"),
          pinned.has(m.id) ? h("span", { title: "Pinned" }, "📌") : null,
          m.edited_at ? h("span", {}, "edited") : null,
          chat.type === "group" && m.plain ? h("span", { class: "unsealed", title: "Readable by the server" + (m.to_bot ? " and by @" + m.to_bot : "") }, "🔓 not encrypted") : null,
          time(m.created_at), status(chat, m)));
      bubble.message = m;
      nodes.push(bubble);
    }
    // A message that is being sent is shown at once, and replaced by the real one when the server has it.
    const waiting = (current.pending || []).filter((p) => !p.done);
    for (const p of waiting) {
      nodes.push(h("div", { class: "bubble mine sending", "data-pending": "1" },
        h("div", { class: "text" }, content(p.text, true)), h("div", { class: "meta" }, h("span", {}, "Sending…"))));
    }
    if (!current.messages.length && !waiting.length) nodes.push(h("p", { class: "empty" }, current.loaded ? "No messages yet." : "Loading…"));
    if (!current.messages.length && current.loaded && chat.type === "bot" && device.can_send) {
      nodes.push(button("Start", async () => {
        await sendText(current.id, null, "/start", {});
        await refreshMessages(true);
      }, "primary start-bot"));
    }
    updateList(box, nodes);
    if (forceBottom || atBottom) box.scrollTop = box.scrollHeight;
  }

  // Changes only what is different. Redrawing everything made the chat jump: pictures vanished for a moment.
  function updateList(box, nodes) {
    const old = new Map(Array.from(box.children, (el) => [el.signature, el]));
    const files = new Map();
    const wanted = nodes.map((node) => {
      const m = node.message;
      const signature = node.outerHTML + (m ? JSON.stringify(m) : "");
      const key = m && !m.locked && attachment(m.text) ? m.id + ":" + m.text : null;
      const kept = old.get(signature);
      if (kept) {
        if (key) files.set(key, shownFiles.get(key));
        return kept;
      }
      node.signature = signature;
      if (key) {
        let file = shownFiles.get(key);
        if (!file || file.dataset.failed) file = attachmentNode(attachment(m.text));
        files.set(key, file);
        node.querySelector(".attachment-slot").replaceWith(file);
      }
      return node;
    });
    shownFiles = files;
    const keep = new Set(wanted);
    for (const el of Array.from(box.children)) if (!keep.has(el)) el.remove();
    wanted.forEach((el, i) => { if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null); });
  }

  const titleChip = (title, color) => title ? h("span", { class: "title-chip accent-" + color }, title) : null;

  function renderComposerState() {
    const chat = current && chatById(current.id);
    if (!chat) return;
    let blocked = "";
    if (!device.can_send) blocked = "This device is read-only";
    else if (chat.type === "channel" && chat.role === "member") blocked = "Only admins can post in this channel";
    else if (!canWrite(chat)) blocked = topicLocked(chat) && !chat.post_admins ? "Only admins can write in this topic" : "Only admins can write in this group";
    els.input.disabled = !!blocked;
    els.send.disabled = !!blocked;
    els.attach.disabled = !!blocked || chat.type === "bot";
    const slow = chat.type === "group" && chat.role === "member" && chat.slow_seconds;
    els.input.placeholder = blocked || (chat.type === "bot" ? "Message to the bot" : slow ? "Message · slow mode " + duration(chat.slow_seconds) : "Message");
    els.input.maxLength = 4000;
    els.emoji.hidden = !(mine.premium && (mine.emoji.length || (mine.shared || []).length) && !blocked);
    renderHint();
  }

  // Command suggestions and the warning that a command is not encrypted.
  function renderHint() {
    const chat = current && chatById(current.id);
    const nodes = chat && !els.input.disabled && !current.edit ? window.TelteBots.hint(chat, els.input.value, (text) => {
      els.input.value = text;
      els.input.focus();
      renderHint();
    }) : [];
    // Rebuilt only when it changes, so a button is not replaced under a finger.
    const signature = nodes.map((n) => n.outerHTML).join("");
    if (els.hint.signature === signature) return;
    els.hint.signature = signature;
    els.hint.hidden = !nodes.length;
    els.hint.replaceChildren(...nodes);
  }

  // Redraws a photo: this removes hidden data such as the place where it was taken.
  async function cleanPhoto(file) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 2560 / bitmap.width, 2560 / bitmap.height);
    const canvas = h("canvas", { width: Math.max(1, Math.round(bitmap.width * scale)), height: Math.max(1, Math.round(bitmap.height * scale)) });
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const type = file.type === "image/png" ? "image/png" : "image/jpeg";
    const blob = await new Promise((r) => canvas.toBlob(r, type, 0.88));
    const name = file.name.replace(/\.[^.]*$/, "") + (type === "image/png" ? ".png" : ".jpg");
    return { blob, name, type };
  }

  let sendingFile = false;
  async function attach() {
    const view = current;
    const chat = view && chatById(view.id);
    if (!chat || !canWrite(chat)) return;
    const limits = await rpc("file_limits");
    if (current !== view) return;
    const ready = Date.now() + limits.wait_left * 1000;
    const input = h("input", { type: "file" });
    const caption = () => field("Caption (optional)", { name: "caption", maxlength: "1000" });
    const done = async () => {
      d.close();
      await refreshChats();
      if (current === view) await refreshMessages(true);
    };
    const upload = form([
      h("label", { class: "field" }, h("span", {}, "File or photo, up to " + Math.round(limits.max / 1048576) + " MB"), input),
      check("Send a photo as a file (original quality, keeps hidden data)", "original", false),
      caption(),
    ], "Send", async (v) => {
      if (sendingFile) throw new Error("A file is already being sent");
      const file = input.files[0];
      if (!file) throw new Error("Choose a file");
      let item = { blob: file, name: file.name, type: file.type };
      if (!v.original && /^image\/(png|jpeg|webp)$/.test(file.type)) {
        if (file.size > 60 * 1048576) throw new Error("This photo is too big");
        item = await cleanPhoto(file);
      }
      if (!item.blob.size) throw new Error("The file is empty");
      if (item.blob.size > limits.max) throw new Error("This file is too big: up to " + Math.round(limits.max / 1048576) + " MB");
      sendingFile = true;
      status.textContent = "Encrypting and uploading… keep this window open.";
      try {
        const sealed = await C.encryptFile(await item.blob.arrayBuffer());
        const path = await rpc("file_reserve", { p_chat: view.id, p_size: sealed.blob.size });
        const { error } = await sb.storage.from("files").upload(path, sealed.blob, { contentType: "application/octet-stream" });
        if (error) throw new Error("Upload failed: " + error.message);
        const type = v.original ? "application/octet-stream" : IMAGE_TYPES.test(item.type) ? item.type : "application/octet-stream";
        const text = pack("f", { path, key: sealed.key, name: item.name.slice(-100), size: item.blob.size, type }, withTokens(v.caption.trim()));
        await sendText(view.id, view.topicId, text, { file: path });
        await done();
      } finally { sendingFile = false; status.textContent = ""; }
    });
    const status = h("small", { role: "status" });
    const byLink = form([field("Link to a photo (https://…)", { name: "url", type: "url", required: true, maxlength: "700", placeholder: "https://" }), caption()],
      "Send photo link", async (v) => {
        await sendText(view.id, view.topicId, pack("l", { url: webLink(v.url) }, withTokens(v.caption.trim())), {});
        await done();
      });
    const fileLink = form([
      field("Link to a file (https://…)", { name: "url", type: "url", required: true, maxlength: "700", placeholder: "https://mega.nz/…" }),
      field("File name (optional)", { name: "name", maxlength: "80", placeholder: "project.zip" }), caption()],
      "Send file link", async (v) => {
        await sendText(view.id, view.topicId, pack("w", { url: webLink(v.url), name: v.name.trim().slice(0, 80) }, withTokens(v.caption.trim())), {});
        await done();
      });
    const d = modal("Attach", upload, status,
      h("small", {}, "Files are encrypted before upload and deleted after 30 days. One file every " + limits.wait + " seconds, " +
        Math.round(limits.day / 1048576) + " MB a day. Used today: " + sizeText(Number(limits.used)) + "."),
      section("Photo by link", byLink),
      section("File by link (Mega, Google Drive and others)", h("small", {}, "The file stays on that service, so it does not count toward your limits. Make sure the link is open to the people in this chat."), fileLink));
    const send = upload.querySelector('button[type="submit"]');
    const tick = () => {
      if (!d.el.isConnected) return;
      const left = Math.ceil((ready - Date.now()) / 1000);
      if (!sendingFile) { send.disabled = left > 0; send.textContent = left > 0 ? "Wait " + left + " s" : "Send"; }
      if (left > 0) setTimeout(tick, 500);
    };
    tick();
  }

  const duration = (n) => n >= 3600 ? n / 3600 + " h" : n >= 60 ? n / 60 + " min" : n + " s";

  async function openChat(id, topicId) {
    const chat = chatById(id);
    if (!chat) return;
    if (current) drafts.set(current.id + ":" + current.topicId, current.edit ? current.draft || "" : els.input.value);
    const topic = chat.type === "group" ? (topicId || (chat.topics[0] && chat.topics[0].id) || null) : null;
    current = { id, topicId: topic, messages: [], members: [], pins: [], loaded: false, more: false };
    els.app.classList.add("chat-open");
    els.chat.classList.remove("none");
    els.input.value = drafts.get(id + ":" + topic) || "";
    renderList(); renderHeader(); renderComposerState(); renderContext(); renderMessages();
    await Promise.all([refreshMessages(true), refreshMembers().catch(fail), refreshPins().catch(fail)]);
    shareHistory(id).catch(console.warn);
  }

  function closeChat() {
    current = null;
    els.app.classList.remove("chat-open");
    els.chat.classList.add("none");
    renderList();
  }

  // ---------- dialogs ----------
  async function openNew(id, dialog) {
    await refreshChats();
    const opening = openChat(id);
    dialog.close();
    await opening;
  }

  function newChat() {
    if (!device.can_send) return toast("This device is read-only", "error");
    const d = modal("New chat");
    const section = (title, el) => h("details", {}, h("summary", {}, title), el);
    const first = section("Direct message", form([field("Username", { name: "u", required: true, placeholder: "@username" })], "Start chat",
      async (v) => {
        if (/_bot\s*$/i.test(v.u)) {
          try { return await openNew(await rpc("open_bot", { p_username: v.u }), d); }
          catch (e) { if (e.message !== "No such bot") throw e; }  // an older account may have such a name
        }
        await openNew(await rpc("create_dm", { p_username: v.u }), d);
      }));
    first.open = true;
    const publicToggle = check("Public group (anyone can find and join it)", "public", false);
    const publicName = field("Group username", { name: "h", pattern: "@?[A-Za-z][A-Za-z0-9_]{3,31}", placeholder: "@mygroup" });
    publicName.hidden = true;
    publicToggle.querySelector("input").addEventListener("change", (e) => {
      publicName.hidden = !e.target.checked;
      publicName.querySelector("input").required = e.target.checked;
      if (!e.target.checked) publicName.querySelector("input").value = "";
    });
    d.body.append(first,
      section("New group", form([field("Group name", { name: "n", required: true, maxlength: "60" }), publicToggle, publicName], "Create group",
        async (v) => openNew(await rpc("create_room", { p_type: "group", p_name: v.n, p_handle: v.public ? v.h : null }), d))),
      section("New channel", form([
        field("Channel name", { name: "n", required: true, maxlength: "60" }),
        field("Public handle", { name: "h", required: true, pattern: "@?[A-Za-z][A-Za-z0-9_]{3,31}", placeholder: "@mychannel" }),
      ], "Create channel", async (v) => openNew(await rpc("create_room", { p_type: "channel", p_name: v.n, p_handle: v.h }), d))),
      section("Join by username", form([field("Group or channel username", { name: "h", required: true, placeholder: "@username" })], "Join",
        async (v) => openNew(await rpc("join_public", { p_handle: v.h }), d))));
  }

  const EMOJIS = ["💬", "📢", "🔥", "😂", "❤️", "👍", "🎮", "🎵", "🎬", "📷", "📚", "💻", "⚽", "🍕", "✈️", "💰",
    "🎨", "🐱", "⭐", "❓", "✅", "💡", "🛠️", "🤖", "👾", "💀", "🎉", "📌"];

  // topic is undefined when a new one is being created.
  function editTopic(topic) {
    const chatId = current.id;
    const emoji = field("Emoji (optional)", { name: "e", maxlength: "16", value: (topic && topic.emoji) || "", placeholder: "Pick below or type one" });
    const input = emoji.querySelector("input");
    const hadPicture = !!(topic && topicPics.has(topic.id));
    let custom;   // undefined: unchanged, null: remove the picture emoji, an id: use this picture emoji
    const note = h("small", {}, hadPicture ? "This topic has a picture emoji. Pick another one or a plain emoji to replace it." : "");
    input.addEventListener("input", () => { if (input.value) { custom = null; note.textContent = ""; } });
    const picker = h("div", { class: "emoji-grid" },
      h("button", { type: "button", "aria-label": "No emoji", onclick: () => { input.value = ""; custom = null; note.textContent = ""; } }, "#"),
      EMOJIS.map((x) => h("button", { type: "button", onclick: () => { input.value = x; custom = null; note.textContent = ""; } }, x)));
    // Premium people can also use their own emoji and the shared packs as the topic emoji.
    const pictures = mine.premium ? [...mine.emoji, ...(mine.shared || [])] : [];
    const picturePicker = pictures.length ? h("div", { class: "emoji-grid" }, pictures.map((e) => h("button", {
      type: "button", title: ":" + e.name + ":", "aria-label": "Picture emoji " + e.name,
      onclick: () => { custom = e.id; input.value = ""; note.textContent = "Picture emoji: :" + e.name + ":"; },
    }, h("img", { class: "custom-emoji", src: fileUrl("premium", e.path), alt: e.name })))) : null;
    const d = modal(topic ? "Edit topic" : "New topic", form([
      field("Topic name", { name: "n", required: true, maxlength: "40", value: topic ? topic.name : "" }), emoji, picker,
      picturePicker ? h("small", {}, "Premium picture emoji") : null, picturePicker, note,
      check("Only admins can write here (good for rules and news)", "lock", !!(topic && topic.post_admins)),
    ], topic ? "Save" : "Create", async (v) => {
      let id = topic && topic.id;
      if (topic) await rpc("update_topic", { p_topic: id, p_name: v.n, p_emoji: custom ? "" : v.e });
      else id = await rpc("create_topic", { p_chat: chatId, p_name: v.n, p_emoji: custom ? "" : v.e });
      if (custom || (custom === null && hadPicture)) await rpc("set_topic_emoji", { p_topic: id, p_custom: custom });
      if (v.lock !== !!(topic && topic.post_admins)) await rpc("set_topic_rules", { p_topic: id, p_post_admins: v.lock });
      d.close();
      await refreshChats();
      if (!topic) await openChat(chatId, id);
    }));
  }

  // ---------- invite links ----------
  async function checkInvite() {
    let code = null;
    try { code = localStorage.getItem("telte-join"); localStorage.removeItem("telte-join"); } catch (e) { return; }
    if (!code || !device.can_view) return;
    const info = await rpc("invite_info", { p_code: code });
    if (!info) return toast("This invite link no longer works", "error");
    if (info.joined) { await refreshChats(); return openChat(info.id); }
    const d = modal("Group invite",
      h("div", { class: "profile-head" }, avatar(info, "big"), h("h3", {}, info.name), h("small", {}, info.members + " members")),
      info.about ? h("p", { class: "info" }, info.about) : null,
      device.can_send ? button("Join group", async () => openNew(await rpc("join_invite", { p_code: code }), d), "primary wide")
        : h("p", {}, "This device is read-only."));
  }

  function banner(userId) {
    const b = badges.get(userId);
    if (!b || (!b.banner && !b.banner_style)) return null;
    return b.banner ? h("div", { class: "banner" }, h("img", { src: fileUrl("premium", b.banner), alt: "" }))
      : h("div", { class: "banner fx fx-" + b.banner_style });
  }

  // The Premium banner is the background behind the profile picture.
  function profileHead(userId, person, name, note) {
    const back = banner(userId);
    return h("div", { class: "profile-top" + (back ? " has-banner" : "") }, back,
      h("div", { class: "profile-head" }, avatar(person, "big"), h("h3", { class: "name" }, name), h("small", {}, note)),
      window.TelteGifts.pinLayer(userId));
  }

  // A label that the TelteMedia team put on an account.
  const labelNote = (label) => label ? h("div", { class: "account-label label-" + label.kind, role: "note" },
    h("strong", {}, "⚠ " + label.title), h("p", {}, label.note)) : null;

  async function personCard(userId) {
    const [p, label] = await Promise.all([rpc("get_profile", { p_user: userId }), rpc("get_label", { p_user: userId })]);
    const row = (label, value) => value ? h("p", { class: "info" }, h("small", {}, label), value) : null;
    const d = modal(userId === me.id ? "My profile, as others see it" : "Profile", profileHead(userId, p, named(p.nickname, userId), p.online ? "online" : "offline"),
      row("Username", "@" + p.username), row("ID", String(p.public_id)), row("About", p.bio),
      p.links.length ? h("p", { class: "info" }, h("small", {}, "Links"), p.links.map((l) =>
        /^https?:\/\//i.test(l) ? h("a", { href: l, target: "_blank", rel: "noopener noreferrer nofollow" }, l) : null)) : null,
      labelNote(label),
      userId !== me.id && device.can_send ? button(withSym("✉", "Send message"), async () => openNew(await rpc("create_dm", { p_username: p.username }), d), "primary wide") : null,
      userId !== me.id && isStaff() ? button(withSym("⚙", "Manage user"), () => window.TelteSupport.userCard(p.username), "wide") : null,
      window.TelteGifts.profileSection(p.username, userId === me.id));
  }
  const isStaff = () => { const role = badges.get(me.id) || {}; return !!(role.owner || role.admin) && device.can_manage; };

  const ADMIN_RIGHTS = [["info", "Change name, description and look"], ["handle", "Change username, public or private"],
    ["add", "Add members and manage the invite link"], ["remove", "Remove members and set chat rules"], ["delete", "Delete messages of others"],
    ["pin", "Pin messages"], ["topics", "Create and edit topics"]];
  const GROUP_ONLY = ["add", "pin", "topics"];
  const COLORS = ["blue", "red", "green", "purple", "orange", "pink", "teal", "gold"];
  const WALLPAPERS = ["none", "night", "ocean", "sunset", "forest", "grape", "dots", "grid"];
  const SLOW = [0, 10, 30, 60, 300, 900, 3600];
  const section = (title, ...content) => h("details", {}, h("summary", {}, title), content);

  // A row of round buttons that behaves like one form field.
  function swatches(label, name, options, value, prefix) {
    const input = h("input", { type: "hidden", name, value: value || options[0] });
    const items = options.map((o) => h("button", {
      type: "button", class: "swatch " + prefix + o, title: o, "aria-label": label + ": " + o, "aria-pressed": String(o === input.value),
      onclick: (e) => {
        input.value = o;
        for (const b of items) b.setAttribute("aria-pressed", String(b === e.currentTarget));
      },
    }));
    return h("div", { class: "field" }, h("span", {}, label), h("div", { class: "swatches" }, items), input);
  }

  async function chatInfo() {
    const chat = chatById(current.id);
    if (chat.type === "dm") return chat.peer && personCard(chat.peer.id);
    if (chat.type === "bot") return chat.bot && showBot(chat.bot.username);
    const members = await rpc("get_members", { p_chat: chat.id });
    const group = chat.type === "group";
    const d = modal(group ? "Group info" : "Channel info");
    d.el.classList.add("accent-" + chat.color);
    const reload = async () => { d.close(); await refreshChats(); if (current) { await refreshMembers(); await chatInfo(); } };
    const rows = members.map((m) => {
      const removable = may(chat, "remove") && m.id !== me.id && m.role !== "owner" && !(m.role === "admin" && chat.role !== "owner");
      const owner = chat.role === "owner" && device.can_send;
      return h("div", { class: "member-box" }, h("div", { class: "member" },
        h("button", { type: "button", class: "who", onclick: () => personCard(m.id).catch(fail) }, avatar(m, "small"),
          h("div", {}, h("strong", { class: "name" }, named(m.nickname, m.id), titleChip(m.title, m.title_color)),
            h("small", {}, "@" + m.username + (m.role !== "member" ? " · " + m.role : "")))),
        owner && m.id !== me.id ? button(m.role === "admin" ? "Remove admin" : "Make admin", async () => {
          await rpc("set_member_role", { p_chat: chat.id, p_user: m.id, p_role: m.role === "admin" ? "member" : "admin" });
          await reload();
        }) : null,
        removable ? button("Remove", async () => {
          if (!confirm("Remove @" + m.username + "?")) return;
          await rpc("remove_member", { p_chat: chat.id, p_user: m.id });
          await reload();
        }, "danger") : null),
        owner && group && m.role !== "member" ? section("Title of @" + m.username, form([
          field("Title (up to 16 characters, empty = none)", { name: "t", maxlength: "16", value: m.title || "" }),
          swatches("Title color", "c", COLORS, m.title_color, "accent-"),
        ], "Save title", async (v) => {
          await rpc("set_member_title", { p_chat: chat.id, p_user: m.id, p_title: v.t, p_color: v.c });
          toast("Saved");
          await reload();
        })) : null,
        owner && m.rights ? section("Admin rights of @" + m.username, form(
          ADMIN_RIGHTS.filter(([k]) => group || !GROUP_ONLY.includes(k)).map(([k, label]) => check(label, k, m.rights[k])), "Save rights", async (v) => {
            const args = { p_chat: chat.id, p_user: m.id };
            for (const [k] of ADMIN_RIGHTS) args["p_" + k] = k in v ? v[k] : m.rights[k];
            await rpc("set_admin_rights", args);
            toast("Saved");
            await reload();
          })) : null);
    });
    const type = group ? (chat.handle ? "Public group · @" + chat.handle : "Private group · joined by invitation") : "Channel · @" + chat.handle;
    d.body.append(...[
      h("div", { class: "cover wall-" + chat.wallpaper }, avatar(chatFace(chat), "big")),
      h("div", { class: "profile-head" }, h("h3", { class: "name" }, h("span", { class: "name-text" }, chat.name), chatMark(chat.id)), h("small", {}, type),
        chat.slow_seconds ? h("small", {}, "Slow mode: " + duration(chat.slow_seconds)) : null,
        chat.post_admins ? h("small", {}, "Only admins can write") : null),
      chat.about ? h("p", { class: "info" }, h("small", {}, "Description"), chat.about) : null,
      !group ? h("small", {}, "Channel posts are not end-to-end encrypted.") : null,
      isStaff() ? button(withSym("✓", verifiedChats.has(chat.id) ? "Remove checkmark" : "Give checkmark"), async () => {
        await rpc("set_chat_verified", { p_chat: chat.id, p_on: !verifiedChats.has(chat.id) });
        await refreshVerified(true);
        toast(verifiedChats.has(chat.id) ? "Checkmark given" : "Checkmark removed");
        d.close(); await chatInfo();
      }, "wide") : null,
      may(chat, "info") ? chatLookSettings(chat, reload) : null,
      may(chat, "handle") ? handleSettings(chat, reload) : null,
      group && may(chat, "remove") ? rulesSettings(chat, reload) : null,
      group && may(chat, "add") ? inviteSettings(chat) : null,
      group && may(chat, "add") ? button(withSym("＋", "Add people from my chats"), () => contactPicker(chat, reload), "wide") : null,
      group && may(chat, "add") ? form([field("Add member by username", { name: "u", required: true, placeholder: "@username" })], "Add", async (v) => {
        await rpc("add_member", { p_chat: chat.id, p_username: v.u });
        await reload();
      }) : null,
      group ? window.TelteBots.groupBots(chat, may(chat, "add"), reload) : null,
      group && (chat.currency || chat.role === "owner") ? button(chat.currency ? "💰 " + chat.currency.name : "Group currency", async () => {
        d.close();
        await window.TelteBots.currency(botContext(), chat.id);
      }, "wide") : null,
      group || chat.role !== "member" ? h("h3", {}, (group ? "Members" : "Subscribers") + " · " + members.length) : null,
      ...rows,
      device.can_send ? button(withSym("⇥", "Leave " + chat.type), async () => {
        if (!confirm("Leave " + chat.name + "?")) return;
        await rpc("leave_chat", { p_chat: chat.id });
        d.close();
        closeChat();
        await refreshChats();
      }, "danger wide") : null,
    ].filter(Boolean));
  }

  // Everyone I have exchanged at least one message with.
  async function contactPicker(chat, reload) {
    const list = await rpc("group_contacts", { p_chat: chat.id });
    const d = modal("Add people", list.length ? list.map((u) => h("div", { class: "member" },
      h("div", { class: "who" }, avatar(u, "small"), h("div", {}, h("strong", { class: "name" }, named(u.nickname, u.id)),
        h("small", {}, u.can_add ? "@" + u.username : "@" + u.username + " · joins only by invite link"))),
      u.can_add ? button("Add", async () => {
        await rpc("add_member", { p_chat: chat.id, p_username: u.username });
        toast("Added");
        d.close();
        await reload();
        if (current && current.id === chat.id) await contactPicker(chatById(chat.id), reload);
      }) : null)) : h("p", {}, "Nobody to add yet. People appear here after you have exchanged a message."));
  }

  function chatLookSettings(chat, reload) {
    let path = chat.avatar_path;
    const picker = picturePicker("g-", (uploaded) => { path = uploaded; });
    return section("Edit " + chat.type, form([
      field("Name", { name: "n", required: true, maxlength: "60", value: chat.name }),
      field("Description", { name: "about", rows: 3, maxlength: "300", value: chat.about }),
      h("label", { class: "field" }, h("span", {}, "Picture"), picker),
      chat.avatar_path ? check("Remove current picture", "remove", false) : null,
      swatches("Color", "color", COLORS, chat.color, "accent-"),
      swatches("Wallpaper", "wall", WALLPAPERS, chat.wallpaper, "wall-"),
    ], "Save changes", async (v) => {
      const next = v.remove ? null : path;
      await rpc("set_chat_info", { p_chat: chat.id, p_name: v.n, p_avatar_path: next, p_about: v.about, p_color: v.color, p_wallpaper: v.wall });
      const old = chat.avatar_path;
      if (old && old !== next && old.startsWith(me.id + "/")) await sb.storage.from("avatars").remove([old]);
      toast("Saved");
      await reload();
    }));
  }

  function handleSettings(chat, reload) {
    const group = chat.type === "group";
    return section(group ? "Group type and username" : "Channel username",
      h("p", {}, !group ? "People find and join the channel by this username." : chat.handle
        ? "Anyone can find and join this group. Clear the username to make it private."
        : "Set a username to make this group public."),
      form([field(group ? "Group username (empty = private)" : "Username", { name: "h", required: !group, pattern: "@?[A-Za-z][A-Za-z0-9_]{3,31}", value: chat.handle || "", placeholder: "@name" })],
        "Save username", async (v) => {
          if (group && chat.handle && !v.h.trim() && !confirm("Make this group private?")) return;
          await rpc("set_group_handle", { p_chat: chat.id, p_handle: v.h });
          toast("Saved");
          await reload();
        }));
  }

  function rulesSettings(chat, reload) {
    const slow = h("select", { name: "slow" }, SLOW.map((n) => h("option", { value: String(n) }, n ? "One message every " + duration(n) : "Off")));
    slow.value = String(chat.slow_seconds);
    // New members see the earlier messages unless this is turned on (it is off by default).
    const hide = check("Hide earlier messages from new members", "hide", false);
    rpc("chat_history_hidden", { p_chat: chat.id }).then((on) => { hide.querySelector("input").checked = !!on; }).catch(console.warn);
    return section("Chat rules", form([
      check("Only admins can write", "admins", chat.post_admins),
      h("label", { class: "field" }, h("span", {}, "Slow mode for members"), slow),
      hide,
      h("small", {}, "When it is off, people who join later can read the whole chat and the pinned messages. When it is on, they see only what is written after they join."),
    ], "Save rules", async (v) => {
      await rpc("set_group_rules", { p_chat: chat.id, p_post_admins: v.admins, p_slow: Number(v.slow) });
      await rpc("set_chat_history", { p_chat: chat.id, p_hide: !!v.hide });
      toast("Saved");
      await reload();
    }));
  }

  function inviteSettings(chat) {
    const area = h("div", { class: "form" });
    const run = async (action) => {
      const code = await rpc("group_invite", { p_chat: chat.id, p_action: action });
      if (!code) return area.replaceChildren(button("Create invite link", () => run("get"), "primary"));
      const link = h("input", { type: "text", class: "invite", readonly: true, "aria-label": "Invite link", value: location.origin + "/#join=" + code });
      area.replaceChildren(link,
        h("div", { class: "row" },
          button(withSym("⎘", "Copy link"), async () => { await navigator.clipboard.writeText(link.value); toast("Copied"); }, "primary"),
          button("New link", async () => { if (confirm("The old link will stop working. Continue?")) await run("reset"); }),
          button("Turn off", () => run("off"), "danger")));
    };
    area.append(button("Show invite link", () => run("get"), "primary"));
    return section("Invite link", h("p", {}, "Anyone with the link can join, even if the group is private."), area);
  }

  // A file input that shrinks the picture, uploads it to my folder and reports the new path.
  function picturePicker(prefix, done) {
    const picker = h("input", {
      type: "file", accept: "image/png,image/jpeg,image/webp",
      onchange: async () => {
        try {
          const file = picker.files[0];
          if (!file) return;
          if (file.size > 10 * 1024 * 1024) throw new Error("Choose an image under 10 MB");
          // Re-drawing the picture strips hidden data such as location, and keeps it small.
          const bitmap = await createImageBitmap(file);
          const side = Math.min(bitmap.width, bitmap.height);
          const canvas = h("canvas", { width: 256, height: 256 });
          canvas.getContext("2d").drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
          const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
          const path = me.id + "/" + prefix + Date.now() + ".jpg";
          const { error } = await sb.storage.from("avatars").upload(path, blob, { contentType: "image/jpeg" });
          if (error) throw new Error(error.message);
          done(path);
          toast("Picture uploaded. Press Save.");
        } catch (e) { fail(e); }
      },
    });
    return picker;
  }

  // ---------- settings ----------
  async function profileSettings() {
    me = await rpc("get_me");
    let avatarPath = me.avatar_path;
    const picker = picturePicker("", (path) => { avatarPath = path; });
    const control = (await rpc("get_me_devices")).control;
    const mayNick = control ? device.can_nick : device.can_send;
    const mayAvatar = control ? device.can_avatar : device.can_send;
    picker.disabled = !mayAvatar;
    const label = await rpc("get_label", { p_user: me.id });
    const d = modal("Profile", profileHead(me.id, me, named(me.nickname, me.id), "@" + me.username + " · ID " + me.public_id), labelNote(label),
      form([
        h("label", { class: "field" }, h("span", {}, "Profile picture"), picker),
        field("Nickname", { name: "nickname", required: true, maxlength: "40", value: me.nickname, readonly: !mayNick }),
        field("About", { name: "bio", rows: 3, maxlength: "300", value: me.bio }),
        field("Links (one per line, up to 5)", { name: "links", rows: 3, value: me.links.join("\n") }),
      ], "Save", async (v) => {
        const old = me.avatar_path;
        await rpc("update_profile", {
          p_nickname: v.nickname, p_bio: v.bio, p_links: v.links.split("\n").map((l) => l.trim()).filter(Boolean),
          p_show_phone: false, p_new_device_can_send: me.new_device_can_send, p_avatar_path: avatarPath,
        });
        if (old && old !== avatarPath) await sb.storage.from("avatars").remove([old]);
        d.close();
        toast("Saved");
      }));
  }

  const RIGHTS = [["send", "Send messages"], ["view", "View chats"], ["nick", "Change nickname"], ["avatar", "Change picture"]];
  const rightChecks = (values) => RIGHTS.map(([key, label]) => check(label, key, values[key]));
  const rightArgs = (v) => ({ p_send: v.send, p_view: v.view, p_nick: v.nick, p_avatar: v.avatar });

  async function devicesSettings() {
    await deviceChanged();
    me = await rpc("get_me");
    const [list, setup] = await Promise.all([rpc("my_devices"), rpc("get_me_devices")]);
    const d = modal("Devices");
    const reload = async () => { d.close(); await devicesSettings(); };
    if (device.can_manage) {
      const toggle = check("Devices control", "control", setup.control);
      const box = toggle.querySelector("input");
      box.addEventListener("change", async () => {
        try {
          const question = box.checked ? "Turn on Devices control? This device becomes the owner device." : "Turn off Devices control?";
          if (!confirm(question)) { box.checked = !box.checked; return; }
          box.disabled = true;
          await rpc("set_device_control", { p_on: box.checked });
          await reload();
        } catch (e) { fail(e); await reload(); }
      });
      d.body.append(toggle);
      if (setup.control) {
        d.body.append(h("section", { class: "device" }, h("strong", {}, "Rights of new devices"),
          form(rightChecks(setup), "Save for new devices", async (v) => {
            await rpc("set_new_device_defaults", rightArgs(v));
            toast("Saved");
            await reload();
          })));
      } else {
        d.body.append(form([check("New devices may send messages after approval", "send", me.new_device_can_send)], "Save default", async (v) => {
          await rpc("set_new_device_defaults", { p_send: v.send, p_view: true, p_nick: setup.nick, p_avatar: setup.avatar });
          toast("Saved");
        }));
      }
    } else if (setup.control) {
      d.body.append(h("p", {}, "Devices control is on. Only the owner device can change devices."));
    }
    for (const x of list) {
      const state = !x.approved ? "waiting for approval" : x.can_send ? "can send" : x.can_view ? "read-only" : "no access to chats";
      const role = setup.control ? (x.is_owner ? "Owner device" : "Device") + " · " : "";
      const card = h("section", { class: "device" }, h("strong", {}, x.name + (x.current ? " (this device)" : "")),
        h("small", {}, role + "Added " + day(x.created_at) + " · " + state + (!setup.control && x.can_manage ? " · manages devices" : "")));
      if (device.can_manage && !x.current) {
        if (!x.approved) {
          card.append(h("p", { class: "code" }, "Approve only if this code matches the new screen: ", h("strong", {}, await C.fingerprint(x.public_key))),
            form([
              setup.control ? h("small", {}, "It gets the rights set for new devices. You can change them after approval.")
                : check("Can send messages", "send", me.new_device_can_send),
              setup.control ? null : check("Can manage devices", "manage", false),
              field("Your recovery password", { name: "password", type: "password", required: true, autocomplete: "off" }),
            ], "Approve", async (v) => {
              const opened = await C.openBackup(await rpc("get_backup"), v.password, me.id, me.public_key);
              const transfer = await C.wrapForDevice(opened.pkcs8, x.public_key, me.id);
              await rpc("approve_device", { p_device: x.id, p_transfer: transfer,
                p_can_send: setup.control ? setup.send : v.send, p_can_manage: setup.control ? false : v.manage });
              await reload();
            }));
        } else if (setup.control) {
          card.append(form(rightChecks({ send: x.can_send, view: x.can_view, nick: x.can_nick, avatar: x.can_avatar }), "Update", async (v) => {
            await rpc("set_device_rights", { p_device: x.id, ...rightArgs(v) });
            await reload();
          }), button("Make owner", async () => {
            if (!confirm("Make " + x.name + " the owner device? This device will lose control.")) return;
            await rpc("transfer_device_owner", { p_device: x.id });
            await reload();
          }));
        } else {
          card.append(form([check("Can send messages", "send", x.can_send), check("Can manage devices", "manage", x.can_manage)], "Update", async (v) => {
            await rpc("set_device_permissions", { p_device: x.id, p_can_send: v.send, p_can_manage: v.manage });
            await reload();
          }));
        }
        card.append(button(x.approved ? "Remove device" : "Reject", async () => {
          if (!confirm("Remove " + x.name + "?")) return;
          await rpc("revoke_device", { p_device: x.id });
          await reload();
        }, "danger"));
      }
      d.body.append(card);
    }
  }

  const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  async function currentSubscription() {
    if (!pushSupported()) return null;
    const worker = await navigator.serviceWorker.getRegistration();
    return worker ? worker.pushManager.getSubscription() : null;
  }
  const saveSubscription = (sub) => {
    const keys = sub.toJSON().keys;
    return rpc("push_save", { p_endpoint: sub.endpoint, p_p256dh: keys.p256dh, p_auth: keys.auth });
  };
  // Notifications are on by default. This remembers that the user switched them off on this device.
  const pushOff = {
    key: () => "telte-push-off:" + me.id,
    get() { try { return !!localStorage.getItem(this.key()); } catch (e) { return false; } },
    set(off) { try { if (off) localStorage.setItem(this.key(), "1"); else localStorage.removeItem(this.key()); } catch (e) { /* private window */ } },
  };
  async function autoPush() {
    if (!pushSupported() || pushOff.get() || !device.can_view) return;
    if (Notification.permission === "granted") return enablePush();
    if (Notification.permission !== "default") return;
    // Browsers only allow the question after a tap or a key press, so it is asked at the first one.
    const events = ["click", "keydown"];
    const ask = () => {
      events.forEach((name) => removeEventListener(name, ask, true));
      if (Notification.permission === "default" && !pushOff.get()) {
        // Saying no is the user's choice; only a real failure is reported.
        enablePush().then(() => toast("Notifications are on"))
          .catch((e) => { if (Notification.permission === "granted") toast("Notifications: " + e.message, "error"); });
      }
    };
    events.forEach((name) => addEventListener(name, ask, true));
  }
  async function enablePush() {
    // The question comes first: some browsers refuse it once the tap is long past.
    if (await Notification.requestPermission() !== "granted") throw new Error("Allow notifications for this site in the browser settings");
    await navigator.serviceWorker.register("sw.js");
    const worker = await navigator.serviceWorker.ready;
    let key = await rpc("push_public_key");
    if (!key) key = (await window.TelteAuth.callFunction("tasks", { action: "key" })).key;
    const bytes = C.unb64(key.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - key.length % 4) % 4));
    let sub = await worker.pushManager.getSubscription();
    // A subscription made for another key cannot be reused.
    if (sub && sub.options.applicationServerKey && C.b64(sub.options.applicationServerKey) !== C.b64(bytes)) { await sub.unsubscribe(); sub = null; }
    sub = sub || await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
    await saveSubscription(sub);
  }

  // Goes through every step and says which one fails.
  async function testPush() {
    const step = async (name, job) => { try { return await job(); } catch (e) { throw new Error("Failed at: " + name + ". " + e.message); } };
    await step("turning notifications on in this browser", enablePush);
    pushOff.set(false);
    const sub = await currentSubscription();
    const r = await step("the server function “tasks”", () => window.TelteAuth.callFunction("tasks", { action: "test", endpoint: sub.endpoint }));
    if (!r.found) throw new Error("The server did not find this device. Reload the page and try again.");
    if (!r.ok) throw new Error("The browser's notification service refused it: " + (r.status || "no answer") + " " + (r.reason || ""));
    return "Sent. It should appear within a few seconds. If it does not, allow notifications for your browser in the settings of your phone or computer.";
  }

  async function notificationSettings() {
    const [settings, sub] = await Promise.all([rpc("get_settings"), currentSubscription()]);
    const d = modal("Notifications");
    const reload = async () => { d.close(); await notificationSettings(); };
    const on = !!sub && Notification.permission === "granted";
    if (!pushSupported()) {
      d.body.append(h("p", {}, "This browser cannot show notifications. On iPhone and iPad first add TelteMedia to the Home Screen (Share → Add to Home Screen), then open it from there."));
    } else if (!device.can_view) {
      d.body.append(h("p", {}, "This device is not allowed to view chats."));
    } else {
      d.body.append(h("p", {}, on ? "Notifications are on for this device." : "Notifications are off for this device."),
        on ? button("Turn off on this device", async () => {
          pushOff.set(true);
          await rpc("push_remove", { p_endpoint: sub.endpoint });
          await sub.unsubscribe();
          await reload();
        }, "wide") : button("Turn on notifications", async () => { await enablePush(); pushOff.set(false); toast("Notifications are on"); await reload(); }, "primary wide"));
      const result = h("p", { class: "push-result", role: "status" });
      d.body.append(button("Send a test notification", async () => {
        result.textContent = "Checking…";
        try { result.textContent = await testPush(); } catch (e) { result.textContent = e.message; }
      }, "wide"), result);
    }
    d.body.append(h("h3", {}, "Notify me about"),
      device.can_send ? form([check("Private chats", "dm", settings.notify_dm), check("Groups", "group", settings.notify_group), check("Channels", "channel", settings.notify_channel)],
        "Save", async (v) => {
          await rpc("set_notify", { p_dm: v.dm, p_group: v.group, p_channel: v.channel });
          toast("Saved");
        }) : h("p", {}, "This device is read-only."),
      h("small", {}, "To silence one chat, open it and press ⋮. Notifications show who wrote, never the text."));
  }

  async function securitySettings() {
    const factors = await sb.auth.mfa.listFactors();
    if (factors.error) throw new Error(factors.error.message);
    const active = factors.data.totp.find((f) => f.status === "verified");
    const settings = await rpc("get_settings");
    const d = modal("Security");
    const area = h("div", {});
    const ok = ({ data, error }) => { if (error) throw new Error(error.message); return data; };
    if (active) {
      area.append(h("p", {}, "Google Authenticator is on."),
        form([field("Current 6-digit code", { name: "code", required: true, pattern: "[0-9]{6}", inputmode: "numeric" })], "Turn off", async (v) => {
          ok(await sb.auth.mfa.challengeAndVerify({ factorId: active.id, code: v.code }));
          ok(await sb.auth.mfa.unenroll({ factorId: active.id }));
          d.close();
          toast("Two-factor is off");
        }));
    } else {
      area.append(h("p", {}, "Add a second step with Google Authenticator."), button("Set up Google Authenticator", async () => {
        for (const f of factors.data.all.filter((f) => f.status !== "verified")) ok(await sb.auth.mfa.unenroll({ factorId: f.id }));
        const data = ok(await sb.auth.mfa.enroll({ factorType: "totp", friendlyName: "Authenticator " + Date.now() }));
        const qr = data.totp.qr_code.startsWith("data:") ? data.totp.qr_code : "data:image/svg+xml;utf8," + encodeURIComponent(data.totp.qr_code);
        area.replaceChildren(
          h("p", {}, "Scan the code in the app, or type the key by hand."),
          h("img", { class: "qr", src: qr, alt: "QR code" }),
          h("p", { class: "code" }, data.totp.secret),
          form([field("6-digit code", { name: "code", required: true, pattern: "[0-9]{6}", inputmode: "numeric" })], "Turn on", async (v) => {
            ok(await sb.auth.mfa.challengeAndVerify({ factorId: data.id, code: v.code }));
            d.close();
            toast("Two-factor is on");
          }));
      }, "primary wide"));
    }
    d.body.append(area, h("hr", {}),
      form([field("New account password (at least 10 characters)", { name: "p", type: "password", required: true, minlength: "10", autocomplete: "new-password" })],
        "Change password", async (v, el) => {
          ok(await sb.auth.updateUser({ password: v.p }));
          ok(await sb.auth.signOut({ scope: "others" }));
          el.reset();
          toast("Password changed. Other sessions are signed out.");
        }),
      h("p", { class: "info" }, h("small", {}, "Your safety code"), await C.fingerprint(me.public_key)));
    if (device.can_manage && device.can_send) {
      d.body.append(h("hr", {}), h("h3", {}, "Login code"));
      if (!settings.device_control) d.body.append(h("p", {}, "Turn on Devices control (Menu → Devices) to ask new devices for a login code."));
      else if (!device.is_owner) d.body.append(h("p", {}, "Only the owner device can change this."));
      else d.body.append(h("p", {}, "A new device must type a 6-digit code that appears only on this owner device."),
        form([check("Ask new devices for a login code", "on", settings.login_code)], "Save login code setting", async (v) => {
          await rpc("set_login_code", { p_on: v.on });
          toast("Saved");
        }));
      d.body.append(h("h3", {}, "Groups"), form([check("Others may add me to groups", "allow", settings.allow_group_add)], "Save group setting", async (v) => {
        await rpc("set_group_privacy", { p_allow: v.allow });
        toast(v.allow ? "Saved" : "Saved. You now join groups only yourself, by invite link or username.");
      }), h("hr", {}));
    }
    if (!me.is_owner && device.can_manage && device.can_send) {
      d.body.append(section("Delete my account",
        h("p", {}, "You lose access and disappear from search. Messages you sent stay in chats. If you ask on the support site, the account can be restored."),
        form([field("Type your username to confirm", { name: "u", required: true, placeholder: "@" + me.username })], "Delete my account", async (v) => {
          if (!confirm("Delete your account?")) return;
          await rpc("delete_my_account", { p_username: v.u });
          location.reload();
        })));
    }
  }

  // ---------- Premium ----------
  const THEME_KEYS = [["bg", "Background"], ["panel", "Panels"], ["accent", "Buttons and highlights"], ["bubble", "My messages"], ["text", "Text"]];
  const DEFAULT_THEME = { bg: "#0b0e17", panel: "#121726", accent: "#1f5bff", bubble: "#0a2a99", text: "#e8ecf7" };
  const THEMES = {
    "Black": { bg: "#000000", panel: "#0d0d0f", accent: "#3b82f6", bubble: "#1e3a5f", text: "#f2f2f2" },
    "Violet": { bg: "#100a1c", panel: "#1a1130", accent: "#8b4be0", bubble: "#482280", text: "#efe9fb" },
    "Forest": { bg: "#07120d", panel: "#0e1f17", accent: "#1f9d55", bubble: "#14532d", text: "#e7f6ec" },
    "Cherry": { bg: "#160a0e", panel: "#231017", accent: "#e0364a", bubble: "#6e1a2a", text: "#fbecee" },
  };
  const FX = ["aurora", "sunset", "ocean", "neon", "gold"];

  // Colours are applied through CSS variables; an empty theme returns the standard look.
  function applyTheme(theme) {
    const root = document.documentElement.style;
    const vars = { bg: "--bg", panel: "--panel", accent: "--blue", bubble: "--blue-deep", text: "--text" };
    for (const [key, name] of Object.entries(vars)) {
      if (theme && theme[key]) root.setProperty(name, theme[key]);
      else root.removeProperty(name);
    }
    if (theme) {
      root.setProperty("--raised", "color-mix(in srgb, var(--panel) 90%, var(--text))");
      root.setProperty("--line", "color-mix(in srgb, var(--panel) 82%, var(--text))");
    } else { root.removeProperty("--raised"); root.removeProperty("--line"); }
  }

  async function refreshStyle() {
    mine = await rpc("get_style");
    mine.shared = mine.premium ? await rpc("get_shared_emoji").catch(() => []) : [];   // packs from the admins, for Premium people
    for (const e of [...mine.emoji, ...mine.shared]) emojiCache.set(e.id, e.path);
    applyTheme(mine.premium && mine.style && mine.style.theme);
    renderComposerState();
  }

  // Uploads to the Premium folder. GIFs are sent as they are; other pictures are redrawn, which removes hidden data.
  async function premiumUpload(file, { maxWidth, maxHeight, gifLimit, type }) {
    if (!file) throw new Error("Choose a file");
    let blob = file, ext = "gif";
    if (file.type === "image/gif") {
      if (file.size > gifLimit) throw new Error("This GIF is too big: up to " + Math.round(gifLimit / 1024) + " KB");
    } else {
      if (type === "gif") throw new Error("Choose a GIF");
      if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 10 * 1024 * 1024) throw new Error("Choose a PNG, JPG, WEBP or GIF picture");
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, maxWidth / bitmap.width, maxHeight / bitmap.height);
      const canvas = h("canvas", { width: Math.max(1, Math.round(bitmap.width * scale)), height: Math.max(1, Math.round(bitmap.height * scale)) });
      canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
      ext = "png";
    }
    const path = me.id + "/" + Date.now() + "-" + Math.floor(Math.random() * 1e6) + "." + ext;
    const { error } = await sb.storage.from("premium").upload(path, blob, { contentType: blob.type || "image/" + ext });
    if (error) throw new Error(error.message);
    return path;
  }
  const dropFile = async (path) => { if (path) await sb.storage.from("premium").remove([path]); };
  const fileInput = (label, accept) => {
    const input = h("input", { type: "file", accept });
    return { input, el: h("label", { class: "field" }, h("span", {}, label), input) };
  };

  async function premiumScreen(openSection) {
    await refreshStyle();
    const style = mine.style || {};
    const d = modal("Premium");
    const reload = async (name) => { d.close(); await refreshBadges(); await premiumScreen(name); };
    const saved = async (name) => { toast("Saved"); await reload(name); };
    const part = (title, ...content) => { const el = section(title, ...content); el.open = title === openSection; return el; };
    const usage = h("p", {}, "My groups: public " + mine.groups.public + " of " + mine.groups.max_public + ", private " + mine.groups.private + " of " + mine.groups.max_private);
    // One payment, 30 days. Paying again adds 30 days to what is left. Paid with Stars in the TelteMedia Telegram bot.
    const stars = await rpc("stars_info").catch(() => ({ enabled: false }));
    const payStars = (label) => !device.can_send ? h("p", {}, "This device is read-only: buy Premium from another device.")
      : !stars.enabled ? h("p", {}, "Payments are not open yet.")
      : form([agreement()], label, async (v) => {
        if (!v.agree) throw new Error("Accept the Terms of Service and Privacy Policy");
        await rpc("accept_terms", { p_version: TERMS_VERSION });
        await window.TelteGifts.goStars("premium");
      });
    const terms = h("small", {}, "One payment for 30 days, no automatic charges. Paid with Telegram Stars in our bot. ",
      legalLink("pricing.html", "Pricing and refunds"));
    if (!mine.premium) {
      d.body.append(
        h("div", { class: "banner fx fx-aurora" }),
        h("h3", {}, "TelteMedia Premium · " + (stars.premium || "") + " ⭐ per month"),
        h("ul", { class: "perks" }, ["Your own pack of up to 20 emoji", "An emoji or a photo as status next to your nickname", "Animated GIF profile picture", "Files up to 50 MB (10 MB without Premium) and a shorter pause between them",
          "Profile banner: a picture, a GIF or moving colours", "Up to 15 public and 20 private groups", "Your own TelteMedia colours"].map((x) => h("li", {}, x))),
        payStars("Pay with Telegram Stars · " + stars.premium + " ⭐"), terms, usage);
      return;
    }

    // status
    let custom = style.status_custom || null;
    const statusField = field("Emoji", { name: "e", maxlength: "16", value: style.status_emoji || "", placeholder: "Pick or type one" });
    const statusInput = statusField.querySelector("input");
    const chosen = h("small", {}, custom ? "Chosen: :" + ((mine.emoji.find((e) => e.id === custom) || {}).name || "") + ":" : "");
    statusInput.addEventListener("input", () => { custom = null; chosen.textContent = ""; });
    const statusPicker = h("div", { class: "emoji-grid" },
      EMOJIS.map((x) => h("button", { type: "button", onclick: () => { statusInput.value = x; custom = null; chosen.textContent = ""; } }, x)),
      mine.emoji.map((e) => h("button", { type: "button", title: ":" + e.name + ":", "aria-label": "Status " + e.name,
        onclick: () => { custom = e.id; statusInput.value = ""; chosen.textContent = "Chosen: :" + e.name + ":"; } },
        h("img", { class: "custom-emoji", src: fileUrl("premium", e.path), alt: e.name }))));

    const photo = fileInput("Photo (or GIF up to 256 KB)", "image/png,image/jpeg,image/webp,image/gif");

    // picture and banner
    const gif = fileInput("GIF up to 2 MB", "image/gif");
    const bannerFile = fileInput("Picture or GIF (GIF up to 5 MB)", "image/png,image/jpeg,image/webp,image/gif");
    const effects = swatches("Moving colours", "fx", FX, style.banner_style, "fx fx-");

    // emoji pack
    const emojiFile = fileInput("Picture (or GIF up to 256 KB)", "image/png,image/jpeg,image/webp,image/gif");

    // theme
    const theme = { ...DEFAULT_THEME, ...(style.theme || {}) };
    const colors = THEME_KEYS.map(([key, label]) => h("label", { class: "color" }, h("input", { type: "color", name: key, value: theme[key],
      oninput: () => applyTheme(readTheme()) }), h("span", {}, label)));
    const readTheme = () => Object.fromEntries(colors.map((c) => { const i = c.querySelector("input"); return [i.name, i.value]; }));
    d.el.addEventListener("close", () => applyTheme(mine.premium && mine.style && mine.style.theme));

    d.body.append(
      h("p", {}, mine.forever ? "Premium is always on for the owner." + (mine.until ? " Paid time: until " + day(mine.until) + "." : "")
        : "Premium is active until " + day(mine.until) + "."), usage,
      part(mine.forever ? "Test the payment" : "Add 30 days · " + stars.premium + " ⭐", payStars("Add 30 days · " + stars.premium + " ⭐"), terms),
      part("Status",
        style.status_path ? h("img", { class: "custom-emoji big status-photo", src: fileUrl("premium", style.status_path), alt: "My status photo" }) : null,
        form([photo.el], "Use photo as status", async () => {
          const path = await premiumUpload(photo.input.files[0], { maxWidth: 128, maxHeight: 128, gifLimit: 256 * 1024 });
          try { await rpc("set_status_photo", { p_path: path }); } catch (e) { await dropFile(path); throw e; }
          await dropFile(style.status_path);
          await saved("Status");
        }),
        form([statusField, statusPicker, chosen], "Save emoji status", async () => {
          await rpc("set_status", { p_emoji: statusInput.value, p_custom: custom });
          await dropFile(style.status_path);
          await saved("Status");
        }),
        style.status_path || style.status_emoji || style.status_custom ? button("Remove status", async () => {
          await rpc("set_status", { p_emoji: "", p_custom: null });
          await dropFile(style.status_path);
          await saved("Status");
        }, "danger") : null),
      part("Animated picture", form([gif.el], "Upload GIF", async () => {
        const path = await premiumUpload(gif.input.files[0], { type: "gif", gifLimit: 2 * 1024 * 1024 });
        await rpc("set_anim_avatar", { p_path: path });
        await dropFile(style.anim_avatar);
        await saved("Animated picture");
      }), style.anim_avatar ? button("Remove animated picture", async () => {
        await rpc("set_anim_avatar", { p_path: null });
        await dropFile(style.anim_avatar);
        await saved("Animated picture");
      }, "danger") : null),
      part("Profile banner", banner(me.id),
        form([bannerFile.el], "Upload banner", async () => {
          const path = await premiumUpload(bannerFile.input.files[0], { maxWidth: 900, maxHeight: 360, gifLimit: 5 * 1024 * 1024 });
          await rpc("set_banner", { p_path: path, p_style: null });
          await dropFile(style.banner_path);
          await saved("Profile banner");
        }),
        form([effects], "Use these colours", async (v) => {
          await rpc("set_banner", { p_path: null, p_style: v.fx });
          await dropFile(style.banner_path);
          await saved("Profile banner");
        }),
        style.banner_path || style.banner_style ? button("Remove banner", async () => {
          await rpc("set_banner", { p_path: null, p_style: null });
          await dropFile(style.banner_path);
          await saved("Profile banner");
        }, "danger") : null),
      part("My emoji pack · " + mine.emoji.length + " of 20",
        h("p", {}, "Type :name: in a message, or press the ☺ button next to the message box."),
        mine.emoji.map((e) => h("div", { class: "member" }, h("img", { class: "custom-emoji big", src: fileUrl("premium", e.path), alt: "" }),
          h("span", { class: "grow" }, ":" + e.name + ":"), button("Delete", async () => {
            await rpc("delete_emoji", { p_id: e.id });
            await dropFile(e.path);
            await reload("My emoji pack · " + (mine.emoji.length - 1) + " of 20");
          }, "danger"))),
        mine.emoji.length < 20 ? form([field("Emoji name (a-z, 0-9, _)", { name: "n", required: true, pattern: "[A-Za-z0-9_]{2,20}" }), emojiFile.el], "Add emoji", async (v) => {
          const path = await premiumUpload(emojiFile.input.files[0], { maxWidth: 128, maxHeight: 128, gifLimit: 256 * 1024 });
          try { await rpc("add_emoji", { p_name: v.n, p_path: path }); } catch (e) { await dropFile(path); throw e; }
          await reload("My emoji pack · " + (mine.emoji.length + 1) + " of 20");
        }) : null),
      part("App colours",
        h("div", { class: "row" }, Object.entries(THEMES).map(([name, values]) => button(name, () => {
          for (const c of colors) { const i = c.querySelector("input"); i.value = values[i.name]; }
          applyTheme(values);
        }))),
        form(colors, "Save colours", async () => {
          await rpc("set_theme", { p_theme: readTheme() });
          await saved("App colours");
        }),
        button("Standard colours", async () => {
          await rpc("set_theme", { p_theme: null });
          await saved("App colours");
        })));
  }

  function emojiPicker() {
    const put = (e) => h("button", {
      type: "button", title: ":" + e.name + ":", "aria-label": "Insert " + e.name,
      onclick: () => { d.close(); els.input.setRangeText(":" + e.name + ":", els.input.selectionStart, els.input.selectionEnd, "end"); els.input.focus(); },
    }, h("img", { class: "custom-emoji", src: fileUrl("premium", e.path), alt: e.name }));
    const packs = new Map();
    for (const e of mine.shared || []) packs.set(e.pack, [...(packs.get(e.pack) || []), e]);
    const d = modal("Emoji",
      mine.emoji.length ? h("small", {}, "My emoji") : null, mine.emoji.length ? h("div", { class: "emoji-grid" }, mine.emoji.map(put)) : null,
      ...[...packs].flatMap(([name, list]) => [h("small", {}, name), h("div", { class: "emoji-grid" }, list.map(put))]));
  }

  async function walletScreen() {
    me = await rpc("get_me");
    const w = await rpc("get_wallet");
    const d = modal("Clusters");
    const reload = async () => { d.close(); await walletScreen(); };
    const kinds = { pack: "Bought clusters", pack_refund: "Refund", gift_buy: "Gift", gift_sell: "Gift sold", gift_upgrade: "Gift upgrade", market_buy: "Gift market" };
    d.body.append(...[
      h("div", { class: "balance" }, h("img", { class: "cluster-logo", src: "cluster.svg", alt: "" }), h("strong", {}, w.balance), h("small", {}, "clusters")),
      device.can_send ? await window.TelteGifts.packs() : h("p", {}, "This device is read-only: buy clusters from another device."),
      button("Gift shop", async () => { d.close(); await window.TelteGifts.shop(); }, "wide"),
      button("Premium", async () => { d.close(); await premiumScreen(); }, "wide"),
      me.is_owner && device.can_manage ? h("details", {}, h("summary", {}, "Owner: issue clusters"), form([
        field("To username", { name: "u", required: true }),
        field("Amount", { name: "a", type: "number", required: true, min: "1", max: "1000000" }),
      ], "Issue", async (v) => {
        await rpc("issue_clusters", { p_username: v.u, p_amount: Number(v.a) });
        toast("Issued");
        await reload();
      })) : null,
      h("h3", {}, "History"),
      ...(w.history.length ? w.history.map((t) => h("div", { class: "tx" },
        h("span", {}, (t.kind === "issue" ? "Issued by TelteMedia" : t.kind === "transfer" ? (t.incoming ? "From @" : "To @") + (t.other || "deleted")
          : (kinds[t.kind] || t.kind) + (t.note && t.kind.startsWith("gift") ? ": " + t.note : "")) + " · " + day(t.created_at)),
        h("strong", { class: t.incoming ? "plus" : "" }, (t.incoming ? "+" : "−") + t.amount))) : [h("p", { class: "empty" }, "No operations yet.")]),
    ].filter(Boolean));
  }


  // Colour of the app on this device. It is kept only here, and never touches what the owners of groups and channels set.
  function appearanceSettings() {
    const T = window.UI.theme;
    let cur = T.load();
    const d = modal("Appearance");
    const tonePreview = { midnight: "#1a2135", graphite: "#202228", violet: "#211b36", forest: "#192a21", wine: "#2a1a1e" };
    const mark = (box, on) => { for (const b of box.children) b.setAttribute("aria-pressed", String(on(b))); };
    const toneBox = h("div", { class: "swatches" }, Object.keys(T.TONES).map((name) => h("button", {
      type: "button", class: "swatch", title: name, "aria-label": "Tone: " + name, "data-k": name, style: "background:" + tonePreview[name],
      "aria-pressed": String(cur.tone === name),
      onclick: () => { cur = { ...cur, tone: name }; T.save(cur); mark(toneBox, (b) => b.dataset.k === name); },
    })));
    const accentBox = h("div", { class: "swatches" }, T.ACCENTS.map(([name, main, deep]) => h("button", {
      type: "button", class: "swatch", title: name, "aria-label": "Colour: " + name, "data-k": name, style: "background:" + (main || "#1f5bff"),
      "aria-pressed": String(main ? cur.accent === main : !cur.accent),
      onclick: () => { cur = { ...cur, accent: main, deep }; T.save(cur); mark(accentBox, (b) => b.dataset.k === name); custom.input.value = main || "#1f5bff"; },
    })));
    const custom = { input: h("input", { type: "color", value: cur.accent || "#1f5bff", "aria-label": "Your own colour" }) };
    d.body.append(
      h("p", {}, "Only on this device. Colours and wallpapers chosen by the owners of groups and channels stay as they set them."),
      h("div", { class: "field" }, h("span", {}, "Background tone"), toneBox),
      h("div", { class: "field" }, h("span", {}, "Buttons and highlights"), accentBox),
      h("label", { class: "field" }, h("span", {}, "Or your own colour"), custom.input),
      button("Use my colour", () => {
        cur = { ...cur, accent: custom.input.value, deep: T.darken(custom.input.value, 0.42) };
        T.save(cur);
        mark(accentBox, () => false);
        toast("Saved");
      }, "wide"),
      button("Back to the standard look", () => {
        cur = { tone: "midnight", accent: null, deep: null };
        T.save(cur);
        mark(toneBox, (b) => b.dataset.k === "midnight"); mark(accentBox, (b) => b.dataset.k === "blue");
        custom.input.value = "#1f5bff";
      }, "wide"));
  }

  async function myGifts() {
    modal("Gifts", window.TelteGifts.profileSection(me.username, true));
  }

  async function adminPanel() {
    await refreshBadges();
    const role = badges.get(me.id) || {};
    if (!role.owner && !role.admin) return toast("Admins only", "error");
    const d = modal("Admin panel");
    const reload = async () => { d.close(); await adminPanel(); };
    const sharedList = await rpc("get_shared_emoji").catch(() => []);
    const packFile = fileInput("Picture (PNG, JPEG, WebP, or a GIF up to 256 KB)", "image/png,image/jpeg,image/webp,image/gif");
    const checkForm = (label, on) => form([field("Public username of the group or channel", { name: "u", required: true, placeholder: "@username" })], label, async (v) => {
      const name = await rpc("set_chat_verified_handle", { p_handle: v.u, p_on: on });
      await refreshVerified(true);
      toast((on ? "Checkmark given to " : "Checkmark removed from ") + name);
    });
    const action = (title, fn, label, value) => form([field("Username", { name: "u", required: true, placeholder: "@username" })], label,
      async (v) => {
        await rpc(fn, { p_username: v.u, p_value: value });
        toast(title);
        await reload();
      });
    d.body.append(...[
      window.TelteSupport.staffTools(!!role.owner),
      h("h3", {}, "Roles and badges"),
      role.owner ? section("Give admin (red shield)", action("Admin added", "set_admin", "Make admin", true)) : null,
      role.owner ? section("Remove admin", action("Admin removed", "set_admin", "Remove admin", false)) : null,
      role.owner ? section("Senior admin",
        h("p", {}, "A senior admin sees the public side of an account (profile, device names, public groups and channels), fixes names, removes pictures and signs devices out. Never private chats. Every action is logged and the person is told."),
        action("Senior admin set", "set_senior", "Make senior admin", true), action("Senior admin removed", "set_senior", "Remove senior role", false)) : null,
      section("Checkmark for a group or channel",
        h("p", {}, "For public ones by username. For a private group open its info and press the button there."),
        checkForm("Give checkmark", true), checkForm("Remove checkmark", false)),
      section("Shared emoji packs",
        h("p", {}, "Every Premium person can use these on top of their own pack: type :name: or press ☺. Names are unique, a pack holds up to 60."),
        ...sharedList.map((e) => h("div", { class: "member" }, h("img", { class: "custom-emoji big", src: fileUrl("premium", e.path), alt: "" }),
          h("span", { class: "grow" }, e.pack + " · :" + e.name + ":"), button("Delete", async () => {
            await rpc("delete_shared_emoji", { p_id: e.id });
            toast("Removed");
            await reload();
          }, "danger"))),
        form([field("Pack name", { name: "p", required: true, maxlength: "30", placeholder: "Memes" }),
          field("Emoji name (a-z, 0-9, _)", { name: "n", required: true, pattern: "[A-Za-z0-9_]{2,20}" }), packFile.el], "Add to pack", async (v) => {
          const path = await premiumUpload(packFile.input.files[0], { maxWidth: 128, maxHeight: 128, gifLimit: 256 * 1024 });
          try { await rpc("add_shared_emoji", { p_pack: v.p, p_name: v.n, p_path: path }); } catch (e) { await dropFile(path); throw e; }
          toast("Added");
          await reload();
        })),
      role.owner ? button(withSym("❖", "Gifts"), () => window.TelteGifts.editor(), "wide") : null,
      role.owner ? section("Manage Premium",
        form([
          field("Username", { name: "u", required: true, placeholder: "@username" }),
          field("Days to add", { name: "days", type: "number", required: true, min: "1", max: "3660", step: "1", value: "30" }),
        ], "Give Premium", async (v) => {
          await rpc("set_premium", { p_username: v.u, p_days: Number(v.days) });
          toast("Premium given");
          await reload();
        }),
        h("h3", {}, "Users with Premium"),
        [...badges.values()].filter((b) => b.premium && !b.owner).map((b) => h("div", { class: "member" },
          h("span", { class: "grow" }, "@" + b.username),
          button("Take away", async () => {
            if (!confirm("Take Premium away from @" + b.username + "?")) return;
            await rpc("set_premium", { p_username: b.username, p_days: 0 });
            toast("Premium removed");
            await reload();
          }, "danger"))),
        [...badges.values()].some((b) => b.premium && !b.owner) ? null : h("small", {}, "Nobody yet.")) : null,
      section("Give verification (blue check)", action("Verified", "set_verified", "Verify", true)),
      section("Remove verification", action("Verification removed", "set_verified", "Remove check", false)),
      h("h3", {}, "Users with badges"),
      ...[...badges.values()].filter((b) => b.owner || b.admin || b.verified).map((b) => h("button", { type: "button", class: "who", onclick: () => personCard(b.id).catch(fail) },
        h("span", { class: "name" }, named("@" + b.username, b.id)))),
    ].filter(Boolean));
  }

  function menu() {
    const d = modal("Menu");
    const item = (label, fn) => button(label, async () => { d.close(); await fn(); }, "wide");
    const role = badges.get(me.id) || {};
    if ((role.owner || role.admin) && device.can_manage) d.body.append(item(withSym("⚙", "Admin panel"), adminPanel));
    d.body.append(
      item(withSym("★", "Premium"), () => premiumScreen()), item(withSym("☻", "Profile"), profileSettings), item(withSym("◈", "Clusters"), walletScreen),
      item(withSym("❖", "Gifts"), myGifts), item(withSym("⌘", "My bots"), () => window.TelteBots.myBots(botContext())),
      item(withSym("◐", "Appearance"), appearanceSettings), item(withSym("▣", "Devices"), devicesSettings), item(withSym("⚿", "Security"), securitySettings), item(withSym("♪", "Notifications"), notificationSettings),
      h("a", { class: "btn wide", href: cfg.supportUrl, target: "_blank", rel: "noopener noreferrer" }, withSym("?", "Support")),
      button(withSym("⇥", "Sign out"), window.TelteAuth.signOut, "danger wide"));
  }

  // ---------- start ----------
  function build() {
    const input = h("textarea", {
      rows: 1, placeholder: "Message", "aria-label": "Message", maxlength: "4000", oninput: () => renderHint(),
      onkeydown: (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) {
          e.preventDefault();
          composer.requestSubmit();
        }
      },
    });
    const send = h("button", { type: "submit", class: "btn primary send", "aria-label": "Send" }, "➤");
    const emoji = h("button", { type: "button", class: "icon-btn", "aria-label": "My emoji", hidden: true, onclick: emojiPicker }, "☺");
    const clip = h("button", { type: "button", class: "icon-btn attach", "aria-label": "Attach a file", onclick: () => attach().catch(fail) }, sym("⇪"));
    let sending = false;
    const composer = h("form", {
      class: "composer",
      onsubmit: async (e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (!text || sending || !current || input.disabled) return;
        const view = current;
        const { id, topicId, reply, edit } = view;
        sending = true;
        input.value = edit ? view.draft || "" : "";
        view.reply = view.edit = null;
        renderContext();
        renderHint();
        const wait = edit ? null : { text: withTokens(text) };
        if (wait) { (view.pending = view.pending || []).push(wait); if (current === view) renderMessages(true); }
        try {
          await sendText(id, topicId, withTokens(text), { reply: reply && reply.id, edit: edit && edit.id });
          refreshChats().catch(console.warn);      // the list is refreshed alongside, the message does not wait for it
          if (edit) await syncMessages([edit.id]);
          else { wait.done = true; await refreshMessages(true); }
        } catch (err) {
          if (current === view) {
            if (edit) { view.draft = input.value; input.value = text; view.edit = edit; }
            else { if (!input.value) input.value = text; view.reply = reply; }
            renderContext();
          }
          fail(err);
        } finally {
          sending = false;
          if (wait) { view.pending = (view.pending || []).filter((p) => p !== wait); if (current === view) renderMessages(); }
        }
      },
    }, clip, emoji, input, send);
    // Tapping Send must not take the focus from the text field: the keyboard would close and the chat would jump.
    send.addEventListener("pointerdown", (e) => e.preventDefault());
    send.addEventListener("mousedown", (e) => e.preventDefault());

    const search = h("input", { type: "search", class: "search", placeholder: "Search chats, groups, people", "aria-label": "Search", maxlength: "40", autocomplete: "off", oninput: onSearch });
    els = { input, send, emoji, attach: clip, search, list: h("nav", { class: "chat-list" }), header: h("header", { class: "bar" }),
      topics: h("div", { class: "topics", hidden: true }), pinned: h("div", { class: "pinned", hidden: true }), messages: h("div", { class: "messages" }),
      context: h("div", { class: "context", hidden: true }), hint: h("div", { class: "hint", hidden: true }) };
    els.chat = h("section", { class: "chat none" },
      h("div", { class: "placeholder" }, h("img", { src: "icon-192.png", alt: "", width: 72, height: 72 }), h("p", {}, "Select a chat to start messaging")),
      els.header, els.topics, els.pinned, els.messages, els.hint, els.context, composer);
    els.app = h("div", { class: "app" },
      h("aside", { class: "sidebar" },
        h("header", { class: "bar" },
          h("button", { type: "button", class: "icon-btn", "aria-label": "Menu", onclick: menu }, "☰"),
          h("img", { src: "icon-64.png", alt: "", width: 30, height: 30 }), h("strong", { class: "grow" }, "TelteMedia"),
          h("button", { type: "button", class: "icon-btn", "aria-label": "View my profile", title: "See your profile as others see it", onclick: () => personCard(me.id).catch(fail) }, h("img", { class: "profile-icon", src: "icon-profile.svg", alt: "", width: 24, height: 24 })),
          h("button", { type: "button", class: "icon-btn", "aria-label": "New chat", onclick: newChat }, "+")),
        h("div", { class: "search-box" }, search),
        els.list),
      els.chat);
    show(els.app);
  }

  function debounce(fn, ms) {
    let t;
    return () => { clearTimeout(t); t = setTimeout(fn, ms); };
  }

  async function deviceChanged() {
    const list = await sb.from("devices").select("id,approved,can_send,can_view,can_nick,can_avatar,can_manage,is_owner").eq("id", device.id);
    if (list.error) return;
    const mine = list.data[0];
    if (!mine || !mine.approved) return window.TelteAuth.signOut();
    if (["can_send", "can_view", "can_nick", "can_avatar", "can_manage", "is_owner"].some((k) => mine[k] !== device[k])) {
      Object.assign(device, mine);
      toast("Permissions of this device changed");
      await refreshChats();
      renderComposerState();
      renderHeader();
      renderMessages();
    }
  }

  async function start(user, dev, keys) {
    if (running) return;
    running = true;
    me = user; device = dev; local = keys;
    build();
    const soonChats = debounce(() => refreshChats().catch(fail), 300);
    const soonMessages = debounce(() => refreshMessages(), 150);
    const soonPins = debounce(() => refreshPins().catch(console.warn), 200);
    sb.channel("telte")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (p) => {
        soonChats();
        if (current && p.new.chat_id === current.id) soonMessages();
      })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "messages" }, (p) => {
        if (!current || p.new.chat_id !== current.id) return;
        syncMessages([p.new.id]).catch(console.warn);
        soonPins();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "chat_members", filter: "user_id=eq." + me.id }, soonChats)
      .on("postgres_changes", { event: "*", schema: "public", table: "devices", filter: "user_id=eq." + me.id }, async (p) => {
        if (p.eventType === "INSERT" && p.new.id !== device.id && device.can_manage) toast("A new device is asking for access: Menu → Devices");
        await deviceChanged();
        await refreshNotices().catch(console.warn);
      })
      .subscribe();
    const beat = () => { if (!document.hidden) rpc("heartbeat").catch(console.warn); };
    const poll = async () => {
      if (document.hidden) return;
      try {
        await deviceChanged();
        await refreshBadges();
        await refreshStyle();
        await refreshVerified();
        await refreshNotices();
        await refreshChats();
        if (current) {
          await refreshMessages(); await refreshMembers(); await refreshPins();
          if (current) await syncMessages(current.messages.map((m) => m.id));
          if (current) shareHistory(current.id).catch(console.warn);
        }
      } catch (e) {
        if (/not approved|Two-factor/.test(e.message)) return window.TelteAuth.signOut();
        console.warn(e);
      }
    };
    watchKeyboard();
    setInterval(beat, 30000);
    setInterval(poll, 30000);
    document.addEventListener("visibilitychange", () => { beat(); poll(); });
    beat();
    await refreshBadges().catch(console.warn);
    await refreshStyle().catch(console.warn);
    await refreshVerified().catch(console.warn);
    await refreshChats().catch(fail);
    addEventListener("hashchange", () => { if (takeInvite()) checkInvite().catch(fail); else openLinked(); });
    await checkInvite().catch(fail);
    openLinked();
    // A tapped notification opens its chat.
    if (navigator.serviceWorker) {
      navigator.serviceWorker.addEventListener("message", (e) => { if (e.data && chatById(e.data.openChat)) openChat(e.data.openChat).catch(fail); });
    }
    refreshNotices().catch(console.warn);
    // Subscribe this device to notifications, and let the server remove old files.
    autoPush().catch(console.warn);
    window.TelteAuth.callFunction("tasks", { action: "cleanup" }).catch(console.warn);
    if (justPaid) afterPayment();
    window.TelteGifts.notices().catch(console.warn);
    setInterval(() => window.TelteGifts.notices().catch(console.warn), 90000);
  }

  function openLinked() {
    const m = /^#chat=([0-9a-f-]{36})$/.exec(location.hash);
    if (!m) return;
    history.replaceState(null, "", location.pathname + location.search);
    if (chatById(m[1])) openChat(m[1]).catch(fail);
  }

  // The confirmation from the bot may arrive a little later than the buyer.
  function afterPayment() {
    const kind = justPaid;
    justPaid = false;
    if (kind === "clusters") {
      toast("Thank you! Your clusters arrive as soon as the payment is confirmed.");
      rpc("get_wallet").then((first) => {
        const wait = (tries) => setTimeout(async () => {
          try {
            const w = await rpc("get_wallet");
            if (w.balance !== first.balance) { toast("Clusters added: you have " + w.balance); return; }
          } catch (e) { console.warn(e); }
          if (tries > 1) wait(tries - 1);
        }, 4000);
        wait(10);
      }).catch(console.warn);
      return;
    }
    toast("Thank you! Premium turns on as soon as the payment is confirmed.");
    const before = mine.until;
    if (before && new Date(before) > new Date()) toast("Premium is active until " + day(before));
    const wait = (tries) => setTimeout(async () => {
      try {
        await refreshStyle();
        if (mine.until && mine.until !== before) { toast("Premium is active until " + day(mine.until)); await refreshBadges(); return; }
      } catch (e) { console.warn(e); }
      if (tries > 1) wait(tries - 1);
    }, 4000);
    wait(10);
  }

  window.TelteApp = { start, running: () => running };
})();
