// Small DOM helpers. User content is only ever inserted as text, never as HTML.
(function () {
  "use strict";
  const cfg = window.TELTE_CONFIG;
  const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, { auth: { flowType: "pkce" } });

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "value") el.value = v;
      else if (k === "class") el.className = v;
      else if (k in el && typeof v !== "string") el[k] = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  const root = document.getElementById("root");
  const show = (...nodes) => root.replaceChildren(...nodes);

  function toast(text, kind) {
    const el = h("div", { class: "toast " + (kind || "") }, text);
    document.getElementById("toasts").append(el);
    setTimeout(() => el.remove(), 5000);
  }
  const fail = (e) => {
    console.error(e);
    toast((e && e.message) || "Something went wrong", "error");
  };

  async function rpc(name, args) {
    const { data, error } = await sb.rpc(name, args);
    if (error) {
      // Banned or deleted while the app is open: start again, which shows why.
      if (error.message === "Account blocked" && window.TelteApp && window.TelteApp.running()) location.reload();
      throw new Error(error.message);
    }
    return data;
  }

  const field = (label, props) => h("label", { class: "field" }, h("span", {}, label),
    h(props.rows ? "textarea" : "input", { name: props.name, ...props }));
  const check = (label, name, checked, disabled) => h("label", { class: "check" },
    h("input", { type: "checkbox", name, checked: !!checked, disabled: !!disabled }), h("span", {}, label));

  // A form that disables its button while working and reports errors.
  function form(children, submitLabel, onSubmit, extraClass) {
    const button = h("button", { type: "submit", class: "btn primary" }, submitLabel);
    const el = h("form", {
      class: "form " + (extraClass || ""),
      onsubmit: async (ev) => {
        ev.preventDefault();
        if (button.disabled) return;
        button.disabled = true;
        try {
          const values = {};
          for (const input of el.querySelectorAll("[name]")) {
            values[input.name] = input.type === "checkbox" ? input.checked : input.value;
          }
          await onSubmit(values, el);
        } catch (e) {
          fail(e);
        } finally {
          button.disabled = false;
        }
      },
    }, children, button);
    return el;
  }

  const button = (label, onclick, cls, props) => h("button", {
    type: "button", class: "btn " + (cls || ""), ...(props || {}),
    onclick: async (ev) => {
      const b = ev.currentTarget;
      b.disabled = true;
      try { await onclick(ev); } catch (e) { fail(e); } finally { b.disabled = false; }
    },
  }, label);

  // Cloudflare Turnstile widget. token() returns the current one-time token.
  function captcha() {
    const box = h("div", { class: "captcha" });
    let token = "", id = null;
    (function render(tries) {
      if (window.turnstile && box.isConnected) {
        id = window.turnstile.render(box, {
          sitekey: cfg.turnstileSiteKey, theme: "dark", size: "flexible",
          callback: (t) => { token = t; },
          "expired-callback": () => { token = ""; },
        });
      } else if (tries < 100) setTimeout(() => render(tries + 1), 100);
    })(0);
    return {
      el: box,
      token() {
        if (!token) throw new Error("Wait for the bot check to finish");
        return token;
      },
      reset() {
        token = "";
        if (id !== null) window.turnstile.reset(id);
      },
    };
  }

  function modal(title, ...content) {
    const body = h("div", { class: "modal-body" }, content);
    const dialog = h("dialog", { class: "modal" },
      h("header", {}, h("h2", {}, title), h("button", { type: "button", class: "icon-btn", "aria-label": "Close", onclick: () => dialog.close() }, "✕")),
      body);
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    return { close: () => dialog.close(), body, el: dialog };
  }

  const fileUrl = (bucket, path) => sb.storage.from(bucket).getPublicUrl(path).data.publicUrl;
  const decor = new Map();  // user id -> badges and Premium decorations

  function avatar(person, size) {
    const name = (person && (person.nickname || person.name)) || "?";
    const el = h("div", { class: "avatar " + (size || "") });
    // Premium users may have a moving picture, which replaces the usual one.
    const extra = person && person.id && decor.get(person.id);
    if (extra && extra.anim) {
      el.append(h("img", { src: fileUrl("premium", extra.anim), alt: "" }));
    } else if (person && person.avatar_path) {
      el.append(h("img", { src: fileUrl("avatars", person.avatar_path), alt: "" }));
    } else {
      el.textContent = Array.from(name)[0].toUpperCase();
      el.classList.add("hue" + (name.codePointAt(0) % 5));
    }
    return el;
  }

  // The same value is in the database (terms_version in update-5.sql). Change both together.
  const TERMS_VERSION = "2026-12-03";
  const legalLink = (href, label) => h("a", { href, target: "_blank", rel: "noopener" }, label);
  const agreement = () => h("label", { class: "check agree" },
    h("input", { type: "checkbox", name: "agree", required: true }),
    h("span", {}, "I agree to the ", legalLink("terms.html", "Terms of Service"), " and ", legalLink("privacy.html", "Privacy Policy")));

  window.UI = { cfg, sb, h, show, toast, fail, rpc, field, check, form, button, captcha, modal, avatar, fileUrl, decor,
    TERMS_VERSION, legalLink, agreement };
})();
