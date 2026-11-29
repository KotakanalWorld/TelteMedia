// Support tickets for everyone, and moderation tools for the owner and admins.
// The buttons here are only convenience: every right is checked again in the database.
(function () {
  "use strict";
  const { cfg, h, toast, fail, rpc, field, check, form, button, modal, avatar } = window.UI;

  const TOPICS = [["account", "Account access"], ["ban", "Ban appeal"], ["payment", "Payment or Premium"],
    ["report", "Report a user"], ["bug", "Bug"], ["other", "Other"]];
  const topic = (id) => (TOPICS.find((t) => t[0] === id) || ["", id])[1];
  const STATE = { open: "Waiting for support", answered: "Answered", closed: "Closed" };
  const when = (iso) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const select = (label, name, options, value) => h("label", { class: "field" }, h("span", {}, label),
    h("select", { name }, options.map(([v, text]) => h("option", { value: v, selected: v === value }, text))));
  const row = (title, note, onclick) => h("button", { type: "button", class: "ticket", onclick: () => Promise.resolve(onclick()).catch(fail) },
    h("strong", {}, title), h("small", {}, note));
  const info = (label, value) => value ? h("p", { class: "info" }, h("small", {}, label), value) : null;
  const notE2E = () => h("small", {}, "Support messages are not end-to-end encrypted: the support team reads them. Never write passwords or codes here.");

  // ---------- one ticket ----------
  async function ticket(id, back) {
    const t = await rpc("ticket_get", { p_id: id });
    const d = modal("Ticket #" + t.id);
    const reload = async () => { d.close(); await ticket(id, back); };
    d.body.append(...[
      h("h3", {}, t.subject),
      h("small", {}, topic(t.category) + " · " + STATE[t.status]),
      t.staff ? h("div", { class: "row" }, button("From @" + t.user, () => userCard(t.user)),
        t.about ? button("About @" + t.about, () => userCard(t.about)) : null) : info("About", t.about ? "@" + t.about : null),
      h("div", { class: "thread" }, t.messages.map((m) => h("div", { class: "note" + (m.staff ? " staff" : "") },
        h("small", {}, (m.staff ? "Support" + (m.author ? " · @" + m.author : "") : t.staff ? "@" + t.user : "You") + " · " + when(m.at)),
        h("div", { class: "text" }, m.body)))),
      t.status === "closed" ? h("p", {}, "This ticket is closed.") : form([field("Reply", { name: "body", rows: 3, required: true, maxlength: "2000" })],
        "Send reply", async (v) => { await rpc("ticket_reply", { p_id: t.id, p_body: v.body }); await reload(); }),
      t.status === "closed" ? null : button("Close ticket", async () => {
        if (!confirm("Close this ticket?")) return;
        await rpc("ticket_close", { p_id: t.id });
        await reload();
      }),
      button("Back to the list", async () => { d.close(); await back(); }),
    ].filter(Boolean));
  }

  // ---------- the user's own tickets ----------
  // options: banned (show the appeal topic first), draft (prefilled new ticket)
  async function open(options) {
    const o = options || {};
    const list = await rpc("my_tickets");
    const d = modal("Support");
    const draft = o.draft || {};
    const fresh = h("details", {}, h("summary", {}, "New ticket"),
      form([
        select("Topic", "category", TOPICS, draft.category || (o.banned ? "ban" : "account")),
        field("Subject", { name: "subject", required: true, minlength: "3", maxlength: "80", value: draft.subject || "" }),
        field("Username of the person (only for reports)", { name: "about", maxlength: "25", placeholder: "@username", value: draft.about || "" }),
        field("Message", { name: "body", rows: 5, required: true, maxlength: "2000", value: draft.body || "" }),
        notE2E(),
      ], "Send to support", async (v) => {
        const id = await rpc("ticket_create", { p_category: v.category, p_subject: v.subject, p_body: v.body, p_about: v.about || null });
        d.close();
        toast("Ticket sent");
        await ticket(id, () => open({ banned: o.banned }));
      }));
    fresh.open = !!o.draft || !list.length;
    d.body.append(...[
      fresh,
      list.length ? h("h3", {}, "My tickets") : null,
      ...list.map((t) => row("#" + t.id + " " + t.subject, topic(t.category) + " · " + STATE[t.status] + " · " + when(t.updated_at),
        async () => { d.close(); await ticket(t.id, () => open({ banned: o.banned })); })),
      h("a", { class: "btn wide", href: cfg.supportUrl, target: "_blank", rel: "noopener noreferrer" }, "Support forum"),
    ].filter(Boolean));
  }

  // A report about a user. The reporter sees and may edit everything that is sent.
  const report = (username, quote, place) => open({ draft: {
    category: "report",
    subject: username ? "Report: @" + username : "Report: " + (place || "a message").slice(0, 60),
    about: username ? "@" + username : "",
    body: (quote ? "Message:\n\"" + quote.slice(0, 1500) + "\"\n\n" : "") + "What is wrong: ",
  } });

  // ---------- staff: ticket queue ----------
  async function queue(status) {
    const list = await rpc("staff_tickets", { p_status: status });
    const d = modal("Support tickets");
    d.body.append(
      h("div", { class: "row" }, Object.keys(STATE).map((s) => button(s[0].toUpperCase() + s.slice(1), async () => { d.close(); await queue(s); },
        s === status ? "primary" : ""))),
      ...(list.length ? list.map((t) => row("#" + t.id + " " + t.subject,
        "@" + t.user + (t.blocked ? " (blocked)" : "") + " · " + topic(t.category) + " · " + when(t.updated_at),
        async () => { d.close(); await ticket(t.id, () => queue(status)); })) : [h("p", {}, "No tickets here.")]));
  }

  // ---------- staff: one account ----------
  const BAN_LENGTHS = [["1", "1 hour"], ["24", "1 day"], ["168", "7 days"], ["720", "30 days"], ["", "Permanent"]];

  async function userCard(username) {
    const u = await rpc("staff_user", { p_username: username });
    const d = modal("Manage @" + u.username);
    const owner = u.email !== null && u.email !== undefined;
    const reload = async () => { d.close(); await userCard(u.username); };
    const act = async (fn, args, done) => { await rpc(fn, { p_username: u.username, ...args }); toast(done); await reload(); };
    const reason = () => field("Reason (the user sees it)", { name: "reason", required: true, minlength: "3", maxlength: "300" });
    const parts = [
      h("div", { class: "profile-head" }, avatar(u, "big"), h("h3", {}, u.nickname), h("small", {}, u.role)),
      info("ID", String(u.public_id)), info("Joined", when(u.created_at)), info("Email (owner only)", u.email),
      info("Two-factor sign-in", u.two_factor ? "On" : "Off"),
      u.banned ? h("p", { class: "warn" }, "Banned " + (u.ban_until ? "until " + when(u.ban_until) : "permanently") +
        (u.ban_by ? " by @" + u.ban_by : "") + ". Reason: " + u.ban_reason) : null,
      u.deleted_at ? h("p", { class: "warn" }, "Deleted " + when(u.deleted_at) + (u.deleted_by ? " by @" + u.deleted_by : "") +
        (u.delete_reason ? ". Reason: " + u.delete_reason : "")) : null,
    ];
    if (u.can_act) {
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

  // The part of the admin panel about people and tickets.
  const staffTools = (isOwner) => h("div", { class: "form" },
    button("Support tickets", () => queue("open"), "primary wide"),
    form([field("Find a user", { name: "u", required: true, placeholder: "@username" })], "Manage user", (v) => userCard(v.u)),
    button("Banned and deleted accounts", blockedList, "wide"),
    isOwner ? button("Staff log", logList, "wide") : null);

  window.TelteSupport = { open, report, userCard, staffTools };
})();
