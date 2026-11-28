// The messenger itself.
(function () {
  "use strict";
  const { cfg, sb, h, show, toast, fail, rpc, field, check, form, button, modal, avatar } = window.UI;
  const C = window.TelteCrypto;

  let me, device, local, els;
  let running = false;
  let chats = [];
  let current = null;   // { id, topicId, messages: [], members: [] }
  const keyCache = new Map();  // chatId -> Map(epoch -> CryptoKey)
  const drafts = new Map();

  // ---------- badges: owner = yellow hammer, admin = red shield, verified = blue check ----------
  let badges = new Map();
  const ICONS = {
    owner: ["Owner", ["M12.9 2.3 21.7 11.1 18.2 14.6 15.6 12 6.1 21.5a2.1 2.1 0 0 1-3-3L12.6 9 9.4 5.8Z"]],
    admin: ["Admin", ["M12 2 20.5 5.2V11c0 5.4-3.5 9.3-8.5 11-5-1.7-8.5-5.6-8.5-11V5.2Z"]],
    verified: ["Verified", ["M4 12.5 9.5 18 20.5 6.5"]],
  };
  function icon(kind) {
    const svg = (tag, attrs) => {
      const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };
    const [title, paths] = ICONS[kind];
    const el = svg("svg", { viewBox: "0 0 24 24", class: "mark mark-" + kind, role: "img", "aria-label": title });
    const tip = svg("title", {});
    tip.textContent = title;
    el.append(tip, ...paths.map((d) => svg("path", { d })));
    return el;
  }
  function marks(userId) {
    const b = badges.get(userId);
    return b ? ["owner", "admin", "verified"].filter((k) => b[k]).map(icon) : [];
  }
  const named = (name, userId) => [h("span", { class: "name-text" }, name), ...marks(userId)];
  const chatLabel = (c) => c.type === "dm" && c.peer ? named(chatTitle(c), c.peer.id) : [h("span", { class: "name-text" }, chatTitle(c))];
  async function refreshBadges() {
    const next = new Map((await rpc("get_badges")).map((b) => [b.id, b]));
    const changed = JSON.stringify([...next]) !== JSON.stringify([...badges]);
    badges = next;
    if (changed) {
      renderList();
      if (current) { renderHeader(); renderMessages(); }
    }
  }

  const chatById = (id) => chats.find((c) => c.id === id);
  const chatTitle = (c) => c.type === "dm" ? (c.peer ? c.peer.nickname : "Deleted user") : c.name;
  const chatFace = (c) => c.type === "dm" ? (c.peer || { nickname: "?" }) : { name: c.name };
  const time = (iso) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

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

  async function sendText(chatId, topicId, text) {
    for (let attempt = 0; ; attempt++) {
      try {
        let chat = chatById(chatId);
        if (chat.type === "channel") {
          return await rpc("send_message", { p_chat: chatId, p_topic: null, p_body: text, p_iv: null, p_epoch: null });
        }
        if (chat.needs_rekey) { await rotate(chatId); await refreshChats(); chat = chatById(chatId); }
        let key = (keyCache.get(chatId) || new Map()).get(chat.key_epoch);
        if (!key) key = (await loadKeys(chatId)).get(chat.key_epoch);
        if (!key) throw new Error("Encryption key is not available yet");
        const sealed = await C.encryptMessage(key, text, { chatId, topicId, senderId: me.id, epoch: chat.key_epoch });
        return await rpc("send_message", { p_chat: chatId, p_topic: topicId, p_body: sealed.body, p_iv: sealed.iv, p_epoch: chat.key_epoch });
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
    if (chat.type === "channel") return rows.map((m) => ({ ...m, text: m.body }));
    let keys = keyCache.get(chat.id) || new Map();
    if (rows.some((m) => !keys.has(m.epoch))) keys = await loadKeys(chat.id);
    return Promise.all(rows.map(async (m) => {
      const key = keys.get(m.epoch);
      if (!key || !m.iv) return { ...m, locked: "Encrypted before you had access" };
      try {
        return { ...m, text: await C.decryptMessage(key, m.body, m.iv, { chatId: chat.id, topicId: m.topic_id, senderId: m.sender_id, epoch: m.epoch }) };
      } catch (e) {
        return { ...m, locked: "This message could not be verified" };
      }
    }));
  }

  // ---------- data ----------
  let chatsJob = null;
  function refreshChats() {
    if (!device.can_view) {
      chats = [];
      if (current) closeChat(); else renderList();
      return Promise.resolve();
    }
    chatsJob = chatsJob || rpc("get_chats").then((list) => {
      chats = list;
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
        const result = await rpc("search_all", { p_query: query });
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
    const mine = chats.filter((c) => [chatTitle(c), c.handle, c.peer && c.peer.username].some((t) => t && t.toLowerCase().includes(query)));
    const nodes = [];
    if (mine.length) nodes.push(h("div", { class: "section" }, "Your chats"), ...mine.map(chatItem));
    if (found) {
      const people = found.users.filter((u) => !chats.some((c) => c.peer && c.peer.id === u.id));
      const channels = found.channels.filter((n) => !chats.some((c) => c.id === n.id));
      if (people.length) nodes.push(h("div", { class: "section" }, "People"), ...people.map((u) =>
        result(u, named(u.nickname, u.id), "@" + u.username, () => personCard(u.id).catch(fail))));
      if (channels.length) nodes.push(h("div", { class: "section" }, "Channels"), ...channels.map((n) =>
        result({ name: n.name }, n.name, "@" + n.handle + (device.can_send ? " · tap to join" : ""), async () => {
          try {
            if (!device.can_send) throw new Error("This device is read-only");
            const id = await rpc("join_channel", { p_handle: n.handle });
            clearSearch();
            await refreshChats();
            await openChat(id);
          } catch (e) { fail(e); }
        })));
    }
    if (!nodes.length) nodes.push(h("p", { class: "empty" }, query.length < 2 ? "Type at least 2 characters" : found ? "Nothing found" : "Searching…"));
    return nodes;
  }

  function renderList() {
    if (!device.can_view) return els.list.replaceChildren(h("p", { class: "empty" }, "This device is not allowed to view chats."));
    if (query) return els.list.replaceChildren(...searchNodes());
    els.list.replaceChildren(...(chats.length ? chats.map(chatItem) : [h("p", { class: "empty" }, "No chats yet. Press + to start one.")]));
  }

  function chatItem(c) {
    return h("button", {
      type: "button", class: "chat-item" + (current && current.id === c.id ? " active" : ""), onclick: () => openChat(c.id),
    },
      h("div", { class: "face" }, avatar(chatFace(c)), c.peer && c.peer.online ? h("i", { class: "dot" }) : null),
      h("div", { class: "grow" }, h("strong", { class: "name" }, chatLabel(c)),
        h("small", {}, c.type === "dm" ? "@" + (c.peer ? c.peer.username : "") : c.type === "group" ? "Group" : "Channel · @" + c.handle)),
      c.unread && !(current && current.id === c.id) ? h("span", { class: "badge" }, c.unread > 99 ? "99+" : c.unread) : null);
  }

  function subtitle(chat) {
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
        h("div", {}, h("strong", { class: "name" }, chatLabel(chat)), h("small", {}, subtitle(chat)))));
    els.topics.hidden = chat.type !== "group";
    if (chat.type === "group") {
      els.topics.replaceChildren(
        ...chat.topics.map((t) => h("button", {
          type: "button", class: "topic" + (t.id === current.topicId ? " active" : ""), onclick: () => openChat(chat.id, t.id),
        }, "# " + t.name)),
        chat.role !== "member" && device.can_send ? h("button", { type: "button", class: "topic add", onclick: newTopic }, "+ Topic") : "");
    }
  }

  function status(chat, m) {
    if (m.sender_id !== me.id || chat.type === "channel") return null;
    const others = current.members.filter((x) => x.id !== me.id);
    const seen = others.filter((x) => new Date(x.last_read_at) >= new Date(m.created_at)).length;
    const label = seen === 0 ? "✓ Unread" : chat.type === "dm" ? "✓✓ Read" : "✓✓ Read by " + seen;
    return h("span", { class: "status" }, label);
  }

  function renderMessages(forceBottom) {
    const chat = current && chatById(current.id);
    if (!chat) return;
    const box = els.messages;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    const nodes = [];
    if (current.more) nodes.push(button("Load older messages", loadOlder, "older"));
    let lastDay = "";
    for (const m of current.messages) {
      const d = day(m.created_at);
      if (d !== lastDay) nodes.push(h("div", { class: "day" }, d));
      lastDay = d;
      const mine = m.sender_id === me.id;
      nodes.push(h("div", { class: "bubble" + (mine && chat.type !== "channel" ? " mine" : "") },
        chat.type === "group" && !mine ? h("button", {
          type: "button", class: "sender", disabled: !m.sender_id, onclick: () => personCard(m.sender_id).catch(fail),
        }, named(m.sender_name || "Deleted user", m.sender_id)) : null,
        h("div", { class: m.locked ? "text locked" : "text" }, m.locked || m.text),
        h("div", { class: "meta" }, time(m.created_at), status(chat, m))));
    }
    if (!current.messages.length) nodes.push(h("p", { class: "empty" }, current.loaded ? "No messages yet." : "Loading…"));
    box.replaceChildren(...nodes);
    if (forceBottom || atBottom) box.scrollTop = box.scrollHeight;
  }

  function renderComposerState() {
    const chat = current && chatById(current.id);
    if (!chat) return;
    let blocked = "";
    if (!device.can_send) blocked = "This device is read-only";
    else if (chat.type === "channel" && chat.role === "member") blocked = "Only admins can post in this channel";
    els.input.disabled = !!blocked;
    els.send.disabled = !!blocked;
    els.input.placeholder = blocked || "Message";
    els.input.maxLength = 4000;
  }

  async function openChat(id, topicId) {
    const chat = chatById(id);
    if (!chat) return;
    if (current) drafts.set(current.id + ":" + current.topicId, els.input.value);
    const topic = chat.type === "group" ? (topicId || (chat.topics[0] && chat.topics[0].id) || null) : null;
    current = { id, topicId: topic, messages: [], members: [], loaded: false, more: false };
    els.app.classList.add("chat-open");
    els.chat.classList.remove("none");
    els.input.value = drafts.get(id + ":" + topic) || "";
    renderList(); renderHeader(); renderComposerState(); renderMessages();
    await Promise.all([refreshMessages(true), refreshMembers().catch(fail)]);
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
      async (v) => openNew(await rpc("create_dm", { p_username: v.u }), d)));
    first.open = true;
    d.body.append(first,
      section("New group", form([field("Group name", { name: "n", required: true, maxlength: "60" })], "Create group",
        async (v) => openNew(await rpc("create_room", { p_type: "group", p_name: v.n }), d))),
      section("New channel", form([
        field("Channel name", { name: "n", required: true, maxlength: "60" }),
        field("Public handle", { name: "h", required: true, pattern: "@?[A-Za-z][A-Za-z0-9_]{3,31}", placeholder: "@mychannel" }),
      ], "Create channel", async (v) => openNew(await rpc("create_room", { p_type: "channel", p_name: v.n, p_handle: v.h }), d))),
      section("Join a channel", form([field("Channel handle", { name: "h", required: true, placeholder: "@channel" })], "Join",
        async (v) => openNew(await rpc("join_channel", { p_handle: v.h }), d))));
  }

  function newTopic() {
    const chatId = current.id;
    const d = modal("New topic", form([field("Topic name", { name: "n", required: true, maxlength: "40" })], "Create", async (v) => {
      const id = await rpc("create_topic", { p_chat: chatId, p_name: v.n });
      d.close();
      await refreshChats();
      await openChat(chatId, id);
    }));
  }

  async function personCard(userId) {
    const p = await rpc("get_profile", { p_user: userId });
    const row = (label, value) => value ? h("p", { class: "info" }, h("small", {}, label), value) : null;
    const d = modal("Profile",
      h("div", { class: "profile-head" }, avatar(p, "big"), h("h3", { class: "name" }, named(p.nickname, userId)), h("small", {}, p.online ? "online" : "offline")),
      row("Username", "@" + p.username), row("ID", String(p.public_id)), row("About", p.bio),
      p.links.length ? h("p", { class: "info" }, h("small", {}, "Links"), p.links.map((l) =>
        /^https?:\/\//i.test(l) ? h("a", { href: l, target: "_blank", rel: "noopener noreferrer nofollow" }, l) : null)) : null,
      p.public_key && userId !== me.id ? row("Safety code", await C.fingerprint(p.public_key)) : null,
      userId !== me.id && device.can_send ? button("Send message", async () => openNew(await rpc("create_dm", { p_username: p.username }), d), "primary wide") : null);
  }

  async function chatInfo() {
    const chat = chatById(current.id);
    if (chat.type === "dm") return chat.peer && personCard(chat.peer.id);
    const members = await rpc("get_members", { p_chat: chat.id });
    const staff = chat.role !== "member" && device.can_send;
    const d = modal(chat.name);
    const reload = async () => { d.close(); await refreshChats(); if (current) { await refreshMembers(); await chatInfo(); } };
    const rows = members.map((m) => {
      const removable = staff && m.id !== me.id && m.role !== "owner" && !(m.role === "admin" && chat.role !== "owner");
      return h("div", { class: "member" },
        h("button", { type: "button", class: "who", onclick: () => personCard(m.id).catch(fail) }, avatar(m, "small"),
          h("div", {}, h("strong", { class: "name" }, named(m.nickname, m.id)), h("small", {}, "@" + m.username + (m.role !== "member" ? " · " + m.role : "")))),
        chat.role === "owner" && m.id !== me.id && device.can_send ? button(m.role === "admin" ? "Remove admin" : "Make admin", async () => {
          await rpc("set_member_role", { p_chat: chat.id, p_user: m.id, p_role: m.role === "admin" ? "member" : "admin" });
          await reload();
        }) : null,
        removable ? button("Remove", async () => {
          if (!confirm("Remove @" + m.username + "?")) return;
          await rpc("remove_member", { p_chat: chat.id, p_user: m.id });
          await reload();
        }, "danger") : null);
    });
    d.body.append(...[
      chat.type === "channel" ? h("p", {}, "Invite people with the handle @" + chat.handle + ". Channel posts are not end-to-end encrypted.") : null,
      staff && chat.type === "group" ? form([field("Add member by username", { name: "u", required: true, placeholder: "@username" })], "Add", async (v) => {
        await rpc("add_member", { p_chat: chat.id, p_username: v.u });
        await reload();
      }) : null,
      ...rows,
      device.can_send ? button("Leave " + chat.type, async () => {
        if (!confirm("Leave " + chat.name + "?")) return;
        await rpc("leave_chat", { p_chat: chat.id });
        d.close();
        closeChat();
        await refreshChats();
      }, "danger wide") : null,
    ].filter(Boolean));
  }

  // ---------- settings ----------
  async function profileSettings() {
    me = await rpc("get_me");
    let avatarPath = me.avatar_path;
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
          const path = me.id + "/" + Date.now() + ".jpg";
          const { error } = await sb.storage.from("avatars").upload(path, blob, { contentType: "image/jpeg" });
          if (error) throw new Error(error.message);
          avatarPath = path;
          toast("Picture uploaded. Press Save.");
        } catch (e) { fail(e); }
      },
    });
    const control = (await rpc("get_me_devices")).control;
    const mayNick = control ? device.can_nick : device.can_send;
    const mayAvatar = control ? device.can_avatar : device.can_send;
    picker.disabled = !mayAvatar;
    const d = modal("Profile",
      h("div", { class: "profile-head" }, avatar(me, "big"), h("h3", { class: "name" }, named(me.nickname, me.id)), h("small", {}, "@" + me.username + " · ID " + me.public_id)),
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

  async function securitySettings() {
    const factors = await sb.auth.mfa.listFactors();
    if (factors.error) throw new Error(factors.error.message);
    const active = factors.data.totp.find((f) => f.status === "verified");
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
  }

  async function walletScreen() {
    me = await rpc("get_me");
    const w = await rpc("get_wallet");
    const d = modal("Clusters");
    const reload = async () => { d.close(); await walletScreen(); };
    const amount = field("Amount", { name: "a", type: "number", required: true, min: "1", max: "1000000", step: "1", inputmode: "numeric" });
    d.body.append(...[
      h("div", { class: "balance" }, h("strong", {}, w.balance), h("small", {}, "clusters · 1 cluster = 1 UAH")),
      button("Buy clusters — Coming soon", () => {}, "wide", { disabled: true }),
      button("Premium, 120 UAH — Coming soon", () => {}, "wide", { disabled: true }),
      h("h3", {}, "Send clusters"),
      device.can_send ? form([field("To username", { name: "u", required: true, placeholder: "@username" }), amount], "Send", async (v) => {
        const n = Number(v.a);
        if (!Number.isInteger(n) || n < 1) throw new Error("Enter a whole number");
        if (!confirm("Send " + n + " clusters to " + v.u + "?")) return;
        await rpc("transfer_clusters", { p_username: v.u, p_amount: n });
        toast("Sent");
        await reload();
      }) : h("p", {}, "This device is read-only."),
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
        h("span", {}, (t.kind === "issue" && t.incoming ? "Issued by TelteMedia" : (t.incoming ? "From @" : "To @") + (t.other || "deleted")) + " · " + day(t.created_at)),
        h("strong", { class: t.incoming ? "plus" : "" }, (t.incoming ? "+" : "−") + t.amount))) : [h("p", { class: "empty" }, "No operations yet.")]),
    ].filter(Boolean));
  }

  async function adminPanel() {
    await refreshBadges();
    const mine = badges.get(me.id) || {};
    if (!mine.owner && !mine.admin) return toast("Admins only", "error");
    const d = modal("Admin panel");
    const reload = async () => { d.close(); await adminPanel(); };
    const action = (title, fn, label, value) => form([field("Username", { name: "u", required: true, placeholder: "@username" })], label,
      async (v) => {
        await rpc(fn, { p_username: v.u, p_value: value });
        toast(title);
        await reload();
      });
    const section = (title, ...content) => h("details", {}, h("summary", {}, title), content);
    d.body.append(...[
      mine.owner ? section("Give admin (red shield)", action("Admin added", "set_admin", "Make admin", true)) : null,
      mine.owner ? section("Remove admin", action("Admin removed", "set_admin", "Remove admin", false)) : null,
      section("Give verification (blue check)", action("Verified", "set_verified", "Verify", true)),
      section("Remove verification", action("Verification removed", "set_verified", "Remove check", false)),
      h("h3", {}, "Users with badges"),
      ...[...badges.values()].map((b) => h("button", { type: "button", class: "who", onclick: () => personCard(b.id).catch(fail) },
        h("span", { class: "name" }, named("@" + b.username, b.id)))),
    ].filter(Boolean));
  }

  function menu() {
    const d = modal("Menu");
    const item = (label, fn) => button(label, async () => { d.close(); await fn(); }, "wide");
    const mine = badges.get(me.id) || {};
    if ((mine.owner || mine.admin) && device.can_manage) d.body.append(item("Admin panel", adminPanel));
    d.body.append(
      item("Profile", profileSettings), item("Clusters", walletScreen), item("Devices", devicesSettings), item("Security", securitySettings),
      h("a", { class: "btn wide", href: cfg.supportUrl, target: "_blank", rel: "noopener noreferrer" }, "Support"),
      button("Sign out", window.TelteAuth.signOut, "danger wide"));
  }

  // ---------- start ----------
  function build() {
    const input = h("textarea", {
      rows: 1, placeholder: "Message", "aria-label": "Message", maxlength: "4000",
      onkeydown: (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) {
          e.preventDefault();
          composer.requestSubmit();
        }
      },
    });
    const send = h("button", { type: "submit", class: "btn primary send", "aria-label": "Send" }, "➤");
    let sending = false;
    const composer = h("form", {
      class: "composer",
      onsubmit: async (e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (!text || sending || !current || input.disabled) return;
        const { id, topicId } = current;
        sending = true;
        input.value = "";
        try {
          await sendText(id, topicId, text);
          await refreshChats();
          await refreshMessages(true);
        } catch (err) {
          if (current && current.id === id && !input.value) input.value = text;
          fail(err);
        } finally { sending = false; }
      },
    }, input, send);

    const search = h("input", { type: "search", class: "search", placeholder: "Search chats, channels, people", "aria-label": "Search", maxlength: "40", autocomplete: "off", oninput: onSearch });
    els = { input, send, search, list: h("nav", { class: "chat-list" }), header: h("header", { class: "bar" }),
      topics: h("div", { class: "topics", hidden: true }), messages: h("div", { class: "messages" }) };
    els.chat = h("section", { class: "chat none" },
      h("div", { class: "placeholder" }, h("img", { src: "icon-192.png", alt: "", width: 72, height: 72 }), h("p", {}, "Select a chat to start messaging")),
      els.header, els.topics, els.messages, composer);
    els.app = h("div", { class: "app" },
      h("aside", { class: "sidebar" },
        h("header", { class: "bar" },
          h("button", { type: "button", class: "icon-btn", "aria-label": "Menu", onclick: menu }, "☰"),
          h("img", { src: "icon-64.png", alt: "", width: 30, height: 30 }), h("strong", { class: "grow" }, "TelteMedia"),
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
    }
  }

  async function start(user, dev, keys) {
    if (running) return;
    running = true;
    me = user; device = dev; local = keys;
    build();
    const soonChats = debounce(() => refreshChats().catch(fail), 300);
    const soonMessages = debounce(() => refreshMessages(), 150);
    sb.channel("telte")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (p) => {
        soonChats();
        if (current && p.new.chat_id === current.id) soonMessages();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "chat_members", filter: "user_id=eq." + me.id }, soonChats)
      .on("postgres_changes", { event: "*", schema: "public", table: "devices", filter: "user_id=eq." + me.id }, async (p) => {
        if (p.eventType === "INSERT" && p.new.id !== device.id && device.can_manage) toast("A new device is asking for access: Menu → Devices");
        await deviceChanged();
      })
      .subscribe();
    const beat = () => { if (!document.hidden) rpc("heartbeat").catch(console.warn); };
    const poll = async () => {
      if (document.hidden) return;
      try {
        await deviceChanged();
        await refreshBadges();
        await refreshChats();
        if (current) { await refreshMessages(); await refreshMembers(); }
      } catch (e) {
        if (/not approved|Two-factor/.test(e.message)) return window.TelteAuth.signOut();
        console.warn(e);
      }
    };
    setInterval(beat, 30000);
    setInterval(poll, 30000);
    document.addEventListener("visibilitychange", () => { beat(); poll(); });
    beat();
    await refreshBadges().catch(console.warn);
    await refreshChats().catch(fail);
  }

  window.TelteApp = { start, running: () => running };
})();
