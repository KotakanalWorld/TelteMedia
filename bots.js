// Bots of users and the group currency. Every right is checked again in the database.
(function () {
  "use strict";
  const { cfg, h, toast, fail, rpc, field, check, form, button, modal, avatar } = window.UI;

  const CURRENCY = [
    ["balance", "show a balance: /balance or /balance @user"], ["top", "show the richest members"],
    ["pay", "send to someone: /pay @user 10"], ["give", "give out: /give @user 10"], ["take", "take away: /take @user 10"],
  ];
  const tag = () => h("span", { class: "bot-tag" }, "BOT");
  const part = (title, ...content) => h("details", {}, h("summary", {}, title), content);

  // ---------- commands ----------
  // Commands the currency of this group answers to, for me.
  function currencyCommands(chat) {
    const c = chat.currency;
    if (!c) return [];
    return CURRENCY.filter(([name]) => (name !== "pay" || c.transfers) && ((name !== "give" && name !== "take") || c.can_issue));
  }

  // Decides whether a text typed in a group is meant for a bot. Anything that is not clearly a command
  // for a bot stays an ordinary, encrypted message.
  function target(chat, text) {
    const m = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]{2,24}))?(?=\s|$)/.exec(text);
    if (!m || chat.type !== "group") return null;
    const name = m[1].toLowerCase(), at = m[2] && m[2].toLowerCase();
    const bots = chat.bots || [];
    if (at) {
      const bot = bots.find((b) => b.username === at);
      return bot ? { bot } : null;
    }
    if (chat.currency && CURRENCY.some(([c]) => c === name)) return { currency: true };
    const found = bots.filter((b) => b.commands.some((c) => c.command === name));
    if (found.length > 1) return { several: found.map((b) => b.username), name };
    return found.length ? { bot: found[0] } : null;
  }

  // What to show above the message field while a command is being typed.
  function hint(chat, text, pick) {
    if (!text.startsWith("/")) return [];
    const nodes = [];
    if (!/\s/.test(text)) {
      const typed = text.slice(1).toLowerCase();
      const all = [];
      if (chat.type === "bot" && chat.bot) all.push(...chat.bot.commands.map((c) => ["/" + c.command, c.description]));
      if (chat.type === "group") {
        all.push(...currencyCommands(chat).map(([c, d]) => ["/" + c, d]));
        const used = new Map();
        for (const b of chat.bots || []) for (const c of b.commands) used.set(c.command, (used.get(c.command) || 0) + 1);
        for (const b of chat.bots || []) {
          for (const c of b.commands) {
            const full = used.get(c.command) > 1 || (chat.currency && CURRENCY.some(([x]) => x === c.command));
            all.push(["/" + c.command + (full ? "@" + b.username : ""), c.description]);
          }
        }
      }
      const found = all.filter(([c]) => c.slice(1).startsWith(typed)).slice(0, 8);
      if (found.length) {
        nodes.push(h("div", { class: "commands" }, found.map(([c, d]) => h("button", { type: "button", class: "command", onclick: () => pick(c + " ") },
          h("strong", {}, c), h("small", {}, d)))));
      }
    }
    const to = target(chat, text);
    if (to) {
      nodes.push(h("small", { class: "unsealed" }, to.several ? "Several bots know this command. Add the bot: /" + to.name + "@" + to.several[0]
        : "Not encrypted: " + (to.bot ? "this goes to @" + to.bot.username : "this command and the answer are readable by the server")));
    }
    return nodes;
  }

  // ---------- one bot ----------
  async function botCard(username, actions) {
    const b = await rpc("bot_card", { p_username: username });
    if (!b) return toast("This bot no longer exists", "error");
    const d = modal("Bot",
      h("div", { class: "profile-head" }, avatar(b, "big"), h("h3", { class: "name" }, h("span", { class: "name-text" }, b.nickname), tag()),
        h("small", {}, "@" + b.username)),
      b.about ? h("p", { class: "info" }, h("small", {}, "About"), b.about) : null,
      h("p", { class: "info" }, h("small", {}, "Made by"), "@" + b.owner),
      b.commands.length ? h("p", { class: "info" }, h("small", {}, "Commands"), b.commands.map((c) => h("span", {}, "/" + c.command + (c.description ? " — " + c.description : "")))) : null,
      h("p", { class: "warn" }, "A bot is run by its author, not by TelteMedia. What you send to a bot is not end-to-end encrypted. Never give it passwords or codes."));
    if (actions) d.body.append(...actions(d, b).filter(Boolean));
  }

  // ---------- my bots ----------
  function secret(label, value) {
    const input = h("input", { type: "text", class: "invite", readonly: true, "aria-label": label, value });
    return h("div", { class: "form" }, h("span", {}, label), input,
      button("Copy " + label.toLowerCase(), async () => { await navigator.clipboard.writeText(value); toast("Copied"); }));
  }
  function showToken(username, token) {
    modal("Token of @" + username,
      h("p", { class: "warn" }, "Copy it now: it is shown only once. Anyone who has it controls the bot. Never publish it, for example on GitHub."),
      secret("Bot token", token), secret("Server address", cfg.supabaseUrl), secret("Public key", cfg.supabaseKey),
      h("a", { class: "btn wide", href: "bots.html", target: "_blank", rel: "noopener" }, "How to run a bot"));
  }

  async function myBots(ctx) {
    const mine = await rpc("my_bots");
    const d = modal("My bots");
    const reload = async () => { d.close(); await ctx.refreshChats(); await myBots(ctx); };
    const send = ctx.device().can_send;
    d.body.append(...[
      h("p", {}, mine.bots.length + " of " + mine.limit + " bots. You write the code and run it on your own computer or server."),
      h("a", { class: "btn wide", href: "bots.html", target: "_blank", rel: "noopener" }, "How to run a bot (with an example)"),
      !send ? h("p", {}, "This device is read-only.") : part("New bot", form([
        field("Bot username (ends in _bot)", { name: "u", required: true, maxlength: "25", pattern: "@?[A-Za-z][A-Za-z0-9_]{1,19}_[Bb][Oo][Tt]", placeholder: "mybot_bot" }),
        field("Bot name", { name: "n", required: true, maxlength: "40" }),
      ], "Create bot", async (v) => {
        const made = await rpc("create_bot", { p_username: v.u, p_nickname: v.n });
        await reload();
        showToken(v.u.trim().replace(/^@/, "").toLowerCase(), made.token);
      })),
      ...mine.bots.map((b) => {
        let path = b.avatar_path;
        const picker = ctx.picturePicker("bot-", (uploaded) => { path = uploaded; });
        return h("section", { class: "device" },
          h("div", { class: "who" }, avatar(b, "small"), h("div", {}, h("strong", { class: "name" }, h("span", { class: "name-text" }, b.nickname), tag()), h("small", {}, "@" + b.username))),
          button("Open chat", async () => { d.close(); await ctx.openBot(b.username); }),
          send ? part("Edit @" + b.username, form([
            field("Bot name", { name: "n", required: true, maxlength: "40", value: b.nickname }),
            field("About", { name: "about", rows: 3, maxlength: "300", value: b.about }),
            h("label", { class: "field" }, h("span", {}, "Bot picture"), picker),
          ], "Save bot", async (v) => {
            await rpc("update_bot", { p_bot: b.id, p_nickname: v.n, p_about: v.about, p_avatar_path: path });
            toast("Saved");
            await reload();
          })) : null,
          send ? button("New token", async () => {
            if (!confirm("The old token will stop working. Continue?")) return;
            showToken(b.username, await rpc("reset_bot_token", { p_bot: b.id }));
          }) : null,
          send ? button("Delete bot", async () => {
            if (!confirm("Delete @" + b.username + " and all private chats with it?")) return;
            await rpc("delete_bot", { p_bot: b.id });
            await reload();
          }, "danger") : null);
      }),
    ].filter(Boolean));
  }

  // ---------- bots of a group ----------
  function groupBots(chat, may, reload) {
    const bots = chat.bots || [];
    if (!bots.length && !may) return null;
    return part("Bots · " + bots.length,
      h("p", {}, "A bot reads only the commands addressed to it. All other messages stay encrypted."),
      ...bots.map((b) => h("div", { class: "member" },
        h("button", { type: "button", class: "who", onclick: () => botCard(b.username).catch(fail) }, avatar(b, "small"),
          h("div", {}, h("strong", { class: "name" }, h("span", { class: "name-text" }, b.nickname), tag()), h("small", {}, "@" + b.username))),
        may ? button("Remove bot", async () => { await rpc("remove_bot", { p_chat: chat.id, p_bot: b.id }); await reload(); }, "danger") : null)),
      may ? form([field("Add bot by username", { name: "u", required: true, placeholder: "@mybot_bot" })], "Add bot", async (v) => {
        await rpc("add_bot", { p_chat: chat.id, p_username: v.u });
        toast("Bot added");
        await reload();
      }) : null);
  }

  // ---------- group currency ----------
  async function currency(ctx, chatId) {
    const chat = ctx.chat(chatId);
    if (!chat) return;
    const info = await rpc("currency_info", { p_chat: chatId });
    const s = info.settings;
    const owner = chat.role === "owner" && ctx.device().can_send;
    const d = modal(info.active ? s.name : "Group currency");
    const reload = async () => { d.close(); await ctx.refreshChats(); await currency(ctx, chatId); };
    if (info.active) {
      d.body.append(h("p", { class: "coin-balance" }, "Your balance: " + ((chat.currency && chat.currency.mine) || 0) + " " + s.name),
        h("small", {}, "A score of this group only. It cannot be bought, sold or exchanged for money or clusters."));
      if (ctx.mayWrite(chat) && (info.can_issue || s.transfers)) {
        const who = field("Member", { name: "u", required: true, placeholder: "@username" });
        const amount = field("Amount", { name: "a", required: true, inputmode: "numeric", pattern: "[0-9]{1,10}" });
        const run = async (command) => {
          const user = who.querySelector("input"), sum = amount.querySelector("input");
          if (!user.reportValidity() || !sum.reportValidity()) return;
          await ctx.command(chatId, "/" + command + " @" + user.value.trim().replace(/^@/, "") + " " + sum.value.trim());
          toast("Done");
          await reload();
        };
        d.body.append(h("div", { class: "form" }, who, amount, h("div", { class: "row" },
          s.transfers ? button("Send mine", () => run("pay"), "primary") : null,
          info.can_issue ? button("Give out", () => run("give"), "primary") : null,
          info.can_issue ? button("Take away", () => run("take"), "danger") : null),
        h("small", {}, "The action appears in the chat as a message of " + s.bot_name + ".")));
      }
      d.body.append(h("h3", {}, "Balances"), ...(info.balances.length ? info.balances.map((b) => h("div", { class: "member balance" },
        h("div", { class: "who" }, h("div", {}, h("strong", { class: "name" }, b.nickname), h("small", {}, "@" + b.username))),
        h("strong", {}, b.amount + " " + s.name))) : [h("p", {}, "Nobody has any yet.")]));
    } else {
      d.body.append(h("p", {}, s && s.enabled ? "The currency is paused: the group owner no longer has Premium. Balances are kept."
        : "The currency of this group is turned off."));
    }
    if (!owner) return;
    const settings = form([
      check("Currency is on", "on", s ? s.enabled : true),
      field("Name of your currency bot", { name: "bot", required: true, maxlength: "32", value: s ? s.bot_name : "Bank" }),
      field("Name of the currency", { name: "name", required: true, maxlength: "20", value: s ? s.name : "", placeholder: "Coins" }),
      check("Members may send it to each other", "transfers", s ? s.transfers : false),
      check("Admins may give it out", "admins", s ? s.admins_issue : true),
    ], "Save currency", async (v) => {
      await rpc("set_currency", { p_chat: chatId, p_enabled: v.on, p_bot_name: v.bot, p_name: v.name, p_transfers: v.transfers, p_admins_issue: v.admins });
      toast("Saved");
      await reload();
    });
    const box = part("Settings (Premium)", h("p", {}, "Only a group owner with Premium can turn the currency on."), settings);
    box.open = !s;
    d.body.append(box);
    if (s) {
      d.body.append(part("Who else may give it out",
        ...info.issuers.map((u) => h("div", { class: "member" }, h("span", {}, "@" + u), button("Remove", async () => {
          await rpc("set_currency_issuer", { p_chat: chatId, p_username: u, p_on: false });
          await reload();
        }, "danger"))),
        form([field("Member username", { name: "u", required: true, placeholder: "@username" })], "Allow", async (v) => {
          await rpc("set_currency_issuer", { p_chat: chatId, p_username: v.u, p_on: true });
          await reload();
        })));
    }
  }

  window.TelteBots = { tag, target, hint, botCard, myBots, groupBots, currency };
})();
