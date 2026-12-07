// Gifts and cluster packs. Every right is checked again in the database; the buttons here are convenience.
// "Gifts" are pictures from the TelteMedia shop. They are not tokens, not blockchain, and cannot be sold for money.
(function () {
  "use strict";
  const { h, toast, fail, rpc, field, check, form, button, modal, fileUrl, sb, agreement, TERMS_VERSION } = window.UI;

  const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const money = (cents) => "$" + (cents / 100).toFixed(2);
  const cluster = () => h("img", { class: "cluster-mini", src: "cluster.svg", alt: "clusters" });
  const price = (n) => h("span", { class: "gift-price" }, cluster(), String(n));

  // The symbol of an upgraded gift is scattered over its backdrop. Only a short plain string is drawn, as text.
  const SPOTS = [[8, 10, -14, 15], [46, 4, 10, 12], [80, 12, 18, 16], [24, 30, 8, 11], [64, 34, -12, 13], [90, 44, 12, 12],
    [6, 52, 16, 13], [36, 62, -8, 15], [72, 66, 6, 11], [14, 82, -16, 14], [52, 88, 14, 12], [86, 84, -10, 15]];
  function pattern(symbol) {
    if (typeof symbol !== "string" || !symbol || symbol.length > 4) return null;
    return h("div", { class: "gift-pattern", "aria-hidden": "true" }, SPOTS.map(([x, y, r, size]) =>
      h("span", { style: "left:" + x + "%;top:" + y + "%;font-size:" + size + "px;transform:rotate(" + r + "deg)" }, symbol)));
  }

  // One gift as a card. A gift that was upgraded shows its own look on a coloured backdrop.
  function card(g, extra) {
    const back = g.backdrop || null;
    const tag = g.kind === "limited"
      ? (g.serial ? "#" + g.serial + (g.total ? " of " + g.total : "") : (g.left !== null && g.left !== undefined ? g.left + " left" : "Limited"))
      : null;
    return h("div", { class: "gift" + (g.upgraded ? " upgraded" : "") + (g.hidden ? " is-hidden" : ""), style: back ? "--back:" + back : null },
      h("div", { class: "gift-art" }, pattern(g.upgraded && g.backdrop ? g.symbol : null), h("img", { src: fileUrl("gifts", g.image), alt: g.name, loading: "lazy" })),
      h("strong", {}, g.name),
      tag ? h("small", { class: "gift-tag" }, tag) : null,
      g.upgraded && g.look ? h("small", {}, g.look) : null,
      g.pinned ? h("small", { class: "gift-pin" }, "Pinned") : null,
      g.listed && !extra ? h("small", { class: "gift-pin" }, "On the market · " + g.list_price) : null,
      extra || null);
  }

  // The pinned gift flies around inside the profile banner, bouncing off the edges like the DVD logo.
  function pinLayer(userId) {
    const layer = h("div", { class: "pin-layer", "aria-hidden": "true" });
    rpc("pinned_gift", { p_user: userId }).then((g) => {
      if (!g) return;
      layer.parentElement && layer.parentElement.classList.add("has-pin");
      const glow = /^#[0-9a-fA-F]{6}$/.test(g.backdrop || "") ? g.backdrop : null;
      layer.append(h("div", { class: "pin-fly" + (glow ? " glows" : ""), style: glow ? "--glow:" + glow : null }, h("img", { src: fileUrl("gifts", g.image), alt: "" })));
    }).catch(() => {});
    return layer;
  }

  // ---------- one of my gifts ----------
  async function myGift(g, after) {
    const shop = await rpc("gifts_shop");
    const d = modal(g.name, card(g));
    const done = async (text) => { toast(text); d.close(); await after(); };
    if (g.listed) {
      d.body.append(h("small", {}, "On the market for " + g.list_price + " clusters. Take it off to give it away, upgrade, sell or hide it."),
        button("Take off the market", async () => { await rpc("market_unlist", { p_id: g.id }); await done("Taken off the market"); }, "wide"));
      return;
    }
    d.body.append(...[
      g.from ? h("small", {}, "From @" + g.from) : null,
      h("small", {}, "Received " + day(g.at)),
      g.can_upgrade && shop.upgrades ? button("Upgrade for " + g.upgrade_price + " clusters", async () => {
        if (!confirm("Upgrade for " + g.upgrade_price + " clusters? You get a random look, glow colour and symbol. This cannot be undone.")) return;
        const n = await rpc("gift_upgrade", { p_id: g.id });
        d.close();
        toast("Upgraded: " + (n.look || "new look"));
        await after();
      }, "primary wide") : (g.can_upgrade ? h("small", {}, "Upgrades are not open yet.") : null),
      form([field("Send to username", { name: "u", required: true, placeholder: "@username" })], "Give away", async (v) => {
        if (!confirm("Give " + g.name + " to " + v.u + "? You cannot take it back.")) return;
        await rpc("gift_send", { p_id: g.id, p_to: v.u });
        await done("Sent");
      }),
      form([field("Price in clusters", { name: "p", type: "number", required: true, min: "1", max: "1000000" })], "Put on the market", async (v) => {
        const p = Number(v.p);
        if (!Number.isInteger(p) || p < 1 || p > 1000000) throw new Error("Price: from 1 to 1000000 clusters");
        await rpc("market_list", { p_id: g.id, p_price: p });
        await done("On the market. Other people can buy it now.");
      }),
      g.can_sell ? button("Sell to TelteMedia for " + g.sell_value + " clusters", async () => {
        if (!confirm("Sell " + g.name + " for " + g.sell_value + " clusters? It goes back to the system.")) return;
        await rpc("gift_sell", { p_id: g.id });
        await done("Sold for " + g.sell_value + " clusters");
      }, "wide") : h("small", {}, "Gifts you received can be kept, upgraded or given away. Only the person who bought a gift can sell it."),
      g.kind === "limited" && !g.hidden ? button(g.pinned ? "Unpin from my profile banner" : "Pin to my profile banner", async () => {
        await rpc("gift_pin", { p_id: g.id, p_on: !g.pinned });
        await done(g.pinned ? "Unpinned" : "Pinned. It now flies around your profile banner.");
      }, "wide") : null,
      button(g.hidden ? "Show on my profile" : "Hide from my profile", async () => {
        await rpc("gift_hide", { p_id: g.id, p_hidden: !g.hidden });
        await done(g.hidden ? "Shown" : "Hidden");
      }, "wide"),
    ].filter(Boolean));
  }

  // ---------- the section at the bottom of a profile ----------
  function profileSection(username, isMe) {
    const box = h("div", { class: "gift-grid" });
    const wrap = h("div", { class: "gifts-section" }, h("h3", {}, "Gifts"), box);
    const load = async () => {
      const list = await rpc("gifts_of", { p_username: isMe ? null : username });
      box.replaceChildren(...(list.length ? list.map((g) => {
        const el = card(g);
        if (isMe) { el.classList.add("tap"); el.tabIndex = 0; el.addEventListener("click", () => myGift(g, async () => { await load(); }).catch(fail)); }
        return el;
      }) : [h("p", { class: "empty" }, isMe ? "No gifts yet. Open the shop to get one." : "No gifts yet.")]));
    };
    load().catch((e) => box.replaceChildren(h("small", {}, e.message)));
    wrap.append(isMe ? button("Open the gift shop", () => shop(), "wide") : button("Send a gift", () => shop(username), "wide"),
      button("Gift market", () => market(), "wide"));
    return wrap;
  }


  // ---------- the market: people sell their gifts to each other for clusters ----------
  async function market() {
    const d = modal("Gift market");
    let mine = false, sort = "new", q = "", timer = null;
    const list = h("div", { class: "gift-grid" });
    const balance = h("strong", {}, "…");
    const refreshBalance = async () => { balance.textContent = String((await rpc("get_wallet")).balance); };
    const load = async () => {
      const rows = await rpc("market_all", { p_sort: sort, p_search: q || null, p_mine: mine });
      list.replaceChildren(...(rows.length ? rows.map((r) => card(r.gift, h("div", { class: "gift-buy" },
        price(r.price), h("small", {}, "from @" + r.seller),
        r.mine
          ? button("Take off", async () => { await rpc("market_unlist", { p_id: r.gift.id }); toast("Taken off the market"); await load(); })
          : button("Buy", async () => {
            if (!confirm("Buy " + r.gift.name + (r.gift.serial ? " #" + r.gift.serial : "") + " for " + r.price + " clusters?")) return;
            await rpc("market_buy", { p_listing: r.id });
            toast("Bought. It is on your profile now.");
            await refreshBalance();
            await load();
          }, "primary")))) : [h("p", { class: "empty" }, mine ? "You have nothing on the market." : "Nothing here yet.")]));
    };
    const tabs = h("div", { class: "row" });
    const tab = (label, isMine) => button(label, async () => {
      mine = isMine;
      for (const b of tabs.children) b.setAttribute("aria-pressed", String(b.dataset.mine === String(isMine)));
      await load();
    }, "", { "data-mine": String(isMine), "aria-pressed": String(isMine === mine) });
    tabs.append(tab("All offers", false), tab("My offers", true));
    const search = h("input", { type: "search", placeholder: "Search by gift name", maxlength: "40", "aria-label": "Search by gift name",
      oninput: (e) => { clearTimeout(timer); timer = setTimeout(() => { q = e.target.value.trim(); load().catch(fail); }, 300); } });
    const order = h("select", { "aria-label": "Order", onchange: (e) => { sort = e.target.value; load().catch(fail); } },
      [["new", "Newest"], ["cheap", "Cheapest first"], ["expensive", "Most expensive first"]].map(([v, t]) => h("option", { value: v }, t)));
    d.body.append(h("div", { class: "balance-line" }, "Your clusters: ", balance), tabs, search, order, list,
      h("small", {}, "To sell your own gift, open it in your profile and press “Put on the market”."));
    await refreshBalance();
    await load();
  }

  // ---------- the shop ----------
  async function shop(toUsername) {
    const data = await rpc("gifts_shop");
    const wallet = await rpc("get_wallet");
    const me = await rpc("get_me");
    const d = modal(toUsername ? "Send a gift to @" + toUsername : "Gift shop");
    const reload = async () => { d.close(); await shop(toUsername); };
    const grid = h("div", { class: "gift-grid" });
    for (const g of data.gifts) {
      const note = !g.active ? "Hidden from the shop"
        : !g.available ? (g.stock !== null && g.sold >= g.stock ? "Sold out" : "Sale ended")
        : g.kind === "limited" ? [g.left !== null ? g.left + " of " + g.stock + " left" : null, g.until ? "until " + day(g.until) : null].filter(Boolean).join(" · ") : null;
      grid.append(card({ ...g, image: g.image, serial: null, total: null, left: null }, h("div", { class: "gift-buy" },
        price(g.price), note ? h("small", {}, note) : null,
        button(toUsername ? "Send" : "Buy", async () => {
          if (!confirm((toUsername ? "Send " : "Buy ") + g.name + " for " + g.price + " clusters" + (toUsername ? " to @" + toUsername : "") + "?")) return;
          await rpc("gift_buy", { p_gift: g.id, p_to: toUsername || null });
          toast(toUsername ? "Sent" : "Bought. It is on your profile now.");
          await reload();
        }, "primary", g.available ? {} : { disabled: true }))));
    }
    d.body.append(...[
      h("div", { class: "balance-line" }, "Your clusters: ", h("strong", {}, String(wallet.balance))),
      data.gifts.length ? grid : h("p", { class: "empty" }, "The shop is empty for now."),
      toUsername ? null : h("small", {}, "To send a gift to someone, open their profile and press “Send a gift”."),
      me.is_owner ? button("Owner: manage gifts", async () => { d.close(); await editor(); }, "wide") : null,
    ].filter(Boolean));
  }

  // ---------- owner: files ----------
  async function uploadImage(file, myId) {
    if (!file) throw new Error("Choose a picture");
    const ext = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" })[file.type];
    if (!ext) throw new Error("Use PNG, JPG, WEBP or GIF");
    if (file.size > 2 * 1024 * 1024) throw new Error("Up to 2 MB");
    const path = myId + "/" + Date.now() + "-" + Math.floor(Math.random() * 1e6) + "." + ext;
    const { error } = await sb.storage.from("gifts").upload(path, file, { contentType: file.type });
    if (error) throw new Error(error.message);
    return path;
  }
  const pictureField = (label) => { const input = h("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/gif" }); return { input, el: h("label", { class: "field" }, h("span", {}, label), input) }; };
  const localInput = (iso) => { if (!iso) return ""; const x = new Date(iso); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 16); };

  // ---------- owner: list ----------
  async function editor() {
    const data = await rpc("gifts_shop");
    const d = modal("Manage gifts");
    const reload = async () => { d.close(); await editor(); };
    d.body.append(...[
      button("New gift", async () => { d.close(); await giftForm(null); }, "primary wide"),
      ...data.gifts.map((g) => h("button", { type: "button", class: "entry", onclick: () => { d.close(); giftForm(g).catch(fail); } },
        h("strong", {}, g.name + (g.active ? "" : " (hidden)")),
        h("small", {}, (g.kind === "limited" ? "Limited" : "Regular") + " · " + g.price + " clusters · sold " + g.sold +
          (g.stock ? " of " + g.stock : "") + (g.until ? " · until " + day(g.until) : "")))),
      h("h3", {}, "Rules"),
      form([
        check("Upgrades are open", "up", data.upgrades),
        check("Everyone may sell gifts, also people who received them", "all", data.everyone_sells),
        field("The system pays this percent of the price when a gift is sold", { name: "p", type: "number", min: "1", max: "100", step: "1", value: String(data.sell_percent), required: true }),
      ], "Save rules", async (v) => {
        await rpc("gift_settings", { p_upgrades: v.up, p_everyone_sells: v.all, p_sell_percent: Number(v.p) });
        toast("Saved");
        await reload();
      }),
    ].filter(Boolean));
  }

  // ---------- owner: one gift ----------
  async function giftForm(g) {
    const me = await rpc("get_me");
    const d = modal(g ? "Edit " + g.name : "New gift");
    const kind = h("select", { name: "kind" }, [["regular", "Regular: always on sale"], ["limited", "Limited: a quantity, a last day, or both"]]
      .map(([v, t]) => h("option", { value: v, selected: g && g.kind === v }, t)));
    const limited = h("div", { class: "form" },
      field("How many exist (leave empty for no cap)", { name: "stock", type: "number", min: "1", max: "1000000", step: "1", value: g && g.stock ? String(g.stock) : "" }),
      field("Can be bought until (leave empty for no end date)", { name: "until", type: "datetime-local", value: localInput(g && g.until) }));
    const sync = () => { limited.hidden = kind.value !== "limited"; };
    kind.addEventListener("change", sync);
    const pic = pictureField(g ? "New picture (leave empty to keep)" : "Picture (PNG, JPG, WEBP or GIF, up to 2 MB)");
    const upgradePrice = field("Upgrade price in clusters", { name: "uprice", type: "number", min: "1", max: "1000000", step: "1", value: g && g.upgrade_price ? String(g.upgrade_price) : "" });
    const body = form([
      field("Name", { name: "name", required: true, maxlength: "40", value: g ? g.name : "" }),
      h("label", { class: "field" }, h("span", {}, "Type"), kind), limited,
      field("Price in clusters", { name: "price", type: "number", required: true, min: "1", max: "1000000", step: "1", value: g ? String(g.price) : "" }),
      pic.el,
      check("Can be upgraded (random look from the list below)", "can", g && g.can_upgrade), upgradePrice,
      check("On sale", "active", g ? g.active : true),
    ], g ? "Save" : "Create", async (v) => {
      const image = pic.input.files[0] ? await uploadImage(pic.input.files[0], me.id) : (g && g.image_path_raw) || (g && g.image);
      if (!image) throw new Error("Choose a picture");
      const limitedKind = v.kind === "limited";
      const id = await rpc("gift_save", {
        p_id: g ? g.id : null, p_name: v.name, p_kind: v.kind, p_price: Number(v.price), p_image: image,
        p_stock: limitedKind && v.stock ? Number(v.stock) : null, p_until: limitedKind && v.until ? new Date(v.until).toISOString() : null,
        p_can_upgrade: v.can, p_upgrade_price: v.can ? Number(v.uprice || 0) : 0, p_active: v.active,
      });
      toast("Saved");
      d.close();
      const fresh = (await rpc("gifts_shop")).gifts.find((x) => x.id === id);
      await giftForm(fresh);
    });
    d.body.append(body);
    sync();
    if (!g) return;
    // looks used by upgrades
    d.body.append(h("h3", {}, "Looks for upgrades"),
      h("small", {}, "An upgrade picks one of these at random. A higher weight means it is more common. The glow colour and the symbol on it are random too, and the rarer ones are harder to get."),
      ...(g.variants.length ? g.variants.map((x) => h("div", { class: "member" },
        h("img", { class: "gift-mini", src: fileUrl("gifts", x.image), alt: "" }), h("span", { class: "grow" }, x.name + " · weight " + x.weight),
        button("Delete", async () => { await rpc("gift_variant_delete", { p_id: x.id }); toast("Deleted"); d.close(); await reopen(g.id); }, "danger"))) : [h("small", {}, "No looks yet.")]));
    const vpic = pictureField("Picture of the look");
    d.body.append(form([field("Name of the look", { name: "vn", required: true, maxlength: "40" }),
      field("Weight (1-1000)", { name: "vw", type: "number", min: "1", max: "1000", step: "1", value: "10", required: true }), vpic.el], "Add look", async (v) => {
      const image = await uploadImage(vpic.input.files[0], me.id);
      await rpc("gift_variant_add", { p_gift: g.id, p_name: v.vn, p_image: image, p_weight: Number(v.vw) });
      toast("Added");
      d.close();
      await reopen(g.id);
    }));
    d.body.append(button("Remove this gift", async () => {
      if (!confirm("Remove " + g.name + "? If people own it, it is only hidden from the shop.")) return;
      const r = await rpc("gift_delete", { p_id: g.id });
      toast(r === "hidden" ? "Hidden from the shop" : "Removed");
      d.close();
      await editor();
    }, "danger wide"));
  }
  async function reopen(id) { const g = (await rpc("gifts_shop")).gifts.find((x) => x.id === id); await giftForm(g); }

  // ---------- packs of clusters ----------
  async function packs(onDone) {
    const list = await rpc("get_packs");
    const accept = h("label", { class: "check agree" }, h("input", { type: "checkbox", name: "agree" }),
      h("span", {}, "I agree to the ", window.UI.legalLink("terms.html", "Terms of Service"), " and ", window.UI.legalLink("privacy.html", "Privacy Policy")));
    const stars = await rpc("stars_info").catch(() => ({ enabled: false }));
    const buyStars = async (p) => {
      if (!accept.querySelector("input").checked) throw new Error("Accept the Terms of Service and Privacy Policy");
      await rpc("accept_terms", { p_version: TERMS_VERSION });
      await goStars(p.id);
    };
    return h("div", { class: "packs" }, h("h3", {}, "Buy clusters"),
      ...(stars.enabled ? [h("small", {}, "Pay with Telegram Stars in our bot:"),
        ...list.filter((p) => p.stars).map((p) => button(p.clusters + " clusters · " + p.stars + " ⭐ Stars", () => buyStars(p), "wide"))]
        : [h("p", {}, "Payments are not open yet.")]),
      accept,
      h("small", {}, "Clusters are for gifts inside TelteMedia only. They cannot be sent to other people or exchanged for money. Paid with Telegram Stars in our bot. ",
        window.UI.legalLink("pricing.html", "Pricing and refunds")));
  }

  // An order is made on the server, then the person is sent to the Telegram bot to pay it.
  async function goStars(item) {
    const r = await rpc("start_stars_payment", { p_item: item });
    if (!/^[A-Za-z0-9_]{5,32}$/.test(r.bot) || !/^[0-9a-f-]{36}$/.test(r.payment)) throw new Error("Bad bot address");
    location.assign("https://t.me/" + r.bot + "?start=" + r.payment);
  }

  // ---------- notices from TelteMedia ----------
  async function notices() {
    const list = await rpc("get_notices");
    if (!list.length) return;
    const last = list[list.length - 1].id;
    const d = modal("TelteMedia", ...list.map((n) => h("p", { class: "info" }, h("small", {}, day(n.at) + (n.kind === "staff" ? " · from the team" : "")), n.text)),
      button("OK", async () => { await rpc("dismiss_notices", { p_upto: last }); d.close(); }, "primary wide"));
  }

  // A gift that was sent in a chat: the server writes the message, the card shows what it holds.
  const GIFT_MARK = "\u27E6gift\u27E7";
  function parse(text) {
    if (typeof text !== "string" || !text.startsWith(GIFT_MARK)) return null;
    try {
      const g = JSON.parse(text.slice(GIFT_MARK.length));
      if (typeof g.name !== "string" || typeof g.image !== "string" || !/^[0-9a-f-]{36}\/[\w.-]{1,120}$/.test(g.image)) return null;
      return g;
    } catch { return null; }
  }
  function bubble(g) {
    const back = /^#[0-9a-fA-F]{6}$/.test(g.backdrop || "") ? g.backdrop : null;
    return h("div", { class: "gift-message" },
      card({ image: g.image, name: g.name, kind: g.kind === "limited" ? "limited" : "regular", serial: g.serial, total: g.total,
        upgraded: !!g.look, look: g.look, backdrop: back, symbol: typeof g.symbol === "string" && g.symbol.length <= 4 ? g.symbol : null },
        h("small", { class: "gift-price" }, "Value: " + Number(g.price || 0) + " clusters")),
      h("small", { class: "gift-for" }, "Gift for @" + String(g.to || "").slice(0, 32)));
  }

  window.TelteGifts = { profileSection, shop, editor, packs, notices, goStars, parse, bubble, pinLayer, market };
})();
