// Moderation tools for the owner and admins. Support requests are handled on the separate support site.
// The buttons here are only convenience: every right is checked again in the database.
(function () {
  "use strict";
  const { h, toast, fail, rpc, field, check, form, button, modal, avatar, sb } = window.UI;

  const when = (iso) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const select = (label, name, options, value) => h("label", { class: "field" }, h("span", {}, label),
    h("select", { name }, options.map(([v, text]) => h("option", { value: v, selected: v === value }, text))));
  const row = (title, note, onclick) => h("button", { type: "button", class: "entry", onclick: () => Promise.resolve(onclick()).catch(fail) },
    h("strong", {}, title), h("small", {}, note));
  const info = (label, value) => value ? h("p", { class: "info" }, h("small", {}, label), value) : null;
  // ---------- staff: one account ----------
  const BAN_LENGTHS = [["1", "1 hour"], ["24", "1 day"], ["168", "7 days"], ["720", "30 days"], ["", "Permanent"]];

  async function userCard(username) {
    const u = await rpc("staff_user", { p_username: username });
    const d = modal("Manage @" + u.username);
    const owner = u.email !== null && u.email !== undefined;
    const reload = async () => { d.close(); await userCard(u.username); };
    const act = async (fn, args, done) => { await rpc(fn, { p_username: u.username, ...args }); toast(done); await reload(); };
    const reason = () => field("Reason (the user sees it)", { name: "reason", required: true, minlength: "3", maxlength: "300" });
    const picturePick = h("label", { class: "field" }, h("span", {}, "New picture"), h("input", { type: "file", accept: "image/png,image/jpeg,image/webp" }));
    const parts = [
      h("div", { class: "profile-head" }, avatar(u, "big"), h("h3", {}, u.nickname), h("small", {}, u.role)),
      info("ID", String(u.public_id)), info("Joined", when(u.created_at)), info("Email (owner only)", u.email),
      info("Two-factor sign-in", u.two_factor ? "On" : "Off"),
      u.banned ? h("p", { class: "warn" }, "Banned " + (u.ban_until ? "until " + when(u.ban_until) : "permanently") +
        (u.ban_by ? " by @" + u.ban_by : "") + ". Reason: " + u.ban_reason) : null,
      u.deleted_at ? h("p", { class: "warn" }, "Deleted " + when(u.deleted_at) + (u.deleted_by ? " by @" + u.deleted_by : "") +
        (u.delete_reason ? ". Reason: " + u.delete_reason : "")) : null,
    ];
    const rank = await rpc("staff_rank").catch(() => "admin");
    const label = await rpc("get_label", { p_user: u.id });
    if (label) parts.push(h("p", { class: "warn" }, "Label: " + label.title + ". " + label.note));
    if (u.can_act) {
      const kind = select("Label", "kind", [["unverified", "Not verified"], ["impersonation", "Claims to be a well-known person"],
        ["scam", "Warnings received (be careful)"], ["custom", "My own text"]], label ? label.kind : "unverified");
      const own = h("div", { class: "form" },
        field("Title (up to 40 characters)", { name: "title", maxlength: "40", value: label && label.kind === "custom" ? label.title : "" }),
        field("Text (up to 300 characters)", { name: "note", rows: 3, maxlength: "300", value: label && label.kind === "custom" ? label.note : "" }));
      const chooser = kind.querySelector("select");
      const showOwn = () => { own.hidden = chooser.value !== "custom"; };
      chooser.addEventListener("change", showOwn);
      parts.push(h("details", {}, h("summary", {}, "Account label"),
        h("p", {}, "Everyone sees it at the bottom of the profile."),
        form([kind, own], "Save label", async (v) => {
          await act("staff_set_label", { p_kind: v.kind, p_title: v.title, p_note: v.note }, "Label saved");
        }),
        label ? button("Remove label", () => act("staff_set_label", { p_kind: null }, "Label removed"), "danger") : null));
      showOwn();
      if (u.banned && !u.ban_locked) parts.push(button("Unban", () => act("staff_unban", {}, "Unbanned"), "primary wide"));
      if (u.ban_locked) parts.push(h("small", {}, "Only the owner can change this ban."));
      else {
        parts.push(h("details", {}, h("summary", {}, u.banned ? "Change the ban" : "Ban"),
          form([select("How long", "hours", BAN_LENGTHS, "24"), reason()], "Ban @" + u.username, async (v) => {
            if (!confirm("Ban @" + u.username + "?")) return;
            await act("staff_ban", { p_hours: v.hours ? Number(v.hours) : null, p_reason: v.reason }, "Banned");
          })));
      }
      if (!u.deleted_at) {
        parts.push(h("details", {}, h("summary", {}, "Delete account"),
          h("p", {}, "The account loses access and disappears from search. It can be restored."),
          form([reason()], "Delete @" + u.username, async (v) => {
            if (!confirm("Delete the account @" + u.username + "?")) return;
            await act("staff_delete", { p_reason: v.reason }, "Account deleted");
          })));
      } else if (u.delete_locked) parts.push(h("small", {}, "Only the owner can restore this account."));
      else parts.push(button("Restore account", () => act("staff_restore", {}, "Account restored"), "primary wide"));
      if (owner && u.two_factor) {
        parts.push(h("details", {}, h("summary", {}, "Lost authenticator"),
          h("p", { class: "warn" }, "Do this only when you are sure the request comes from the real owner of the account, for example from their own email " + u.email + "."),
          form([check("I have checked who is asking", "sure", false)], "Turn off two-factor", async (v) => {
            if (!v.sure) throw new Error("Check who is asking first");
            const request = await rpc("request_mfa_reset", { p_username: u.username });
            await window.TelteAuth.callFunction("staff-reset-2fa", { request });
            toast("Two-factor is off. The user can sign in with the password.");
            await reload();
          })));
      }
    }
    if (u.can_act && (rank === "owner" || rank === "senior")) {
      parts.push(h("details", {}, h("summary", {}, "Senior admin tools"),
        h("p", {}, "You see only the public side of the account. Private chats cannot be read. Everything here is logged and the person is told."),
        button("Look at profile, devices and public groups", async () => {
          const v = await rpc("senior_view", { p_username: u.username });
          const w = modal("@" + v.username, h("p", { class: "info" }, h("small", {}, "Nickname"), v.nickname),
            h("h3", {}, "Devices"),
            ...(v.devices.length ? v.devices.map((x) => h("p", { class: "info" }, h("small", {}, when(x.created_at) + (x.approved ? "" : " · waiting for approval")),
              x.name + (x.can_send ? "" : " · read-only") + (x.can_manage ? " · manages devices" : ""))) : [h("small", {}, "No devices.")]),
            h("h3", {}, "Public groups and channels"),
            ...(v.chats.length ? v.chats.map((x) => h("p", { class: "info" }, h("small", {}, x.type + " · " + x.role + " · " + x.members + " members"),
              x.name + " @" + x.handle)) : [h("small", {}, "None.")]));
          return w;
        }, "wide"),
        form([field("New nickname (empty = keep)", { name: "nick", maxlength: "40" }), field("New username (empty = keep)", { name: "uname", maxlength: "24" }), reason()],
          "Change name", async (v) => {
            await rpc("senior_set_names", { p_username: u.username, p_nickname: v.nick, p_new_username: v.uname, p_reason: v.reason });
            toast("Changed");
            d.close();
            await userCard(v.uname ? v.uname.toLowerCase() : u.username);
          }),
        form([picturePick, reason()], "Set profile picture", async (v) => {
          const file = picturePick.querySelector("input").files[0];
          if (!file) throw new Error("Choose a picture");
          if (file.size > 10 * 1024 * 1024) throw new Error("Choose an image under 10 MB");
          // Re-drawn as a small square, which also strips hidden data such as location.
          const bitmap = await createImageBitmap(file);
          const side = Math.min(bitmap.width, bitmap.height);
          const canvas = h("canvas", { width: 256, height: 256 });
          canvas.getContext("2d").drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
          const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
          const mine = await rpc("get_me");
          const path = mine.id + "/g-" + Date.now() + ".jpg";
          const { error } = await sb.storage.from("avatars").upload(path, blob, { contentType: "image/jpeg" });
          if (error) throw new Error(error.message);
          await act("senior_set_avatar", { p_path: path, p_reason: v.reason }, "Picture changed");
        }),
        form([reason()], "Remove profile picture", async (v) => { await act("senior_clear_avatar", { p_reason: v.reason }, "Picture removed"); }),
        form([reason()], "Sign out all devices", async (v) => {
          if (!confirm("Sign out every device of @" + u.username + "? They come back with their recovery key.")) return;
          await act("senior_reset_sessions", { p_reason: v.reason }, "Signed out");
        })));
    }
    if (u.payments && u.payments.length) {
      parts.push(h("details", {}, h("summary", {}, "Payments"), u.payments.map((p) => h("p", { class: "info" },
        h("small", {}, (p.paid_at ? when(p.paid_at) : "No date") + " · " + p.status + (p.mode === "test" ? " · test" : "")),
        p.order + (p.amount ? " · " + (p.amount / 100).toFixed(2) + " " + p.currency : "")))));
    }
    d.body.append(...parts.filter(Boolean));
  }

  async function blockedList() {
    const list = await rpc("staff_blocked");
    const d = modal("Banned and deleted");
    d.body.append(...(list.length ? list.map((u) => row("@" + u.username,
      u.kind === "deleted" ? "Deleted" : "Banned " + (u.until ? "until " + when(u.until) : "permanently"),
      async () => { d.close(); await userCard(u.username); })) : [h("p", {}, "Nobody.")]));
  }

  async function logList() {
    const list = await rpc("staff_log_list");
    const d = modal("Staff log");
    d.body.append(...(list.length ? list.map((l) => h("p", { class: "info" },
      h("small", {}, when(l.at) + " · @" + (l.actor || "?")),
      l.action + " → @" + (l.target || "?") + (l.note ? " (" + l.note + ")" : ""))) : [h("p", {}, "Empty.")]));
  }

  // The part of the admin panel about people.
  const staffTools = (isOwner) => h("div", { class: "form" },
    form([field("Find a user", { name: "u", required: true, placeholder: "@username" })], "Manage user", (v) => userCard(v.u)),
    button("Banned and deleted accounts", blockedList, "wide"),
    isOwner ? button("Staff log", logList, "wide") : null);

  window.TelteSupport = { userCard, staffTools };
})();
