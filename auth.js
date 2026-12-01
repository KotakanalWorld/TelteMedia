// Sign in, sign up, two-factor, profile completion, device approval and encryption key setup.
(function () {
  "use strict";
  const { cfg, sb, h, show, toast, fail, rpc, field, form, button, captcha, avatar, TERMS_VERSION, legalLink, agreement } = window.UI;
  const C = window.TelteCrypto;
  let timer = null;

  // ---------- local device storage (IndexedDB keeps non-exportable keys) ----------
  function idb(mode, run) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open("telte", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("kv");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction("kv", mode);
        const req = run(tx.objectStore("kv"));
        tx.oncomplete = () => { db.close(); resolve(req.result); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  }
  const load = (key) => idb("readonly", (s) => s.get(key));
  const save = (key, value) => idb("readwrite", (s) => s.put(value, key));

  function screen(title, ...content) {
    clearTimeout(timer);
    show(h("main", { class: "auth" }, h("div", { class: "card" },
      h("img", { class: "logo", src: "icon-192.png", alt: "", width: 84, height: 84 }),
      h("h1", {}, title), content,
      h("nav", { class: "foot" }, legalLink("pricing.html", "Pricing"), legalLink("terms.html", "Terms"), legalLink("privacy.html", "Privacy"),
        h("a", { class: "support", href: cfg.supportUrl, target: "_blank", rel: "noopener noreferrer" }, "Support")))));
  }
  const link = (label, fn) => h("button", { type: "button", class: "link", onclick: fn }, label);
  const signOut = async () => {
    // This browser must stop receiving notifications of the account.
    try {
      const worker = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
      const subscription = worker && await worker.pushManager.getSubscription();
      if (subscription) {
        await sb.rpc("push_remove", { p_endpoint: subscription.endpoint });
        await subscription.unsubscribe();
      }
    } catch (e) { console.warn(e); }
    await sb.auth.signOut({ scope: "local" });
    location.reload();
  };
  const check = ({ error }) => { if (error) throw new Error(error.message); };

  async function callFunction(name, body) {
    const slug = (cfg.functions && cfg.functions[name]) || name; // the address of the function in Supabase
    const { data, error } = await sb.functions.invoke(slug, { body });
    if (error) {
      let message = "Server is unavailable. Try again.";
      try { message = (await error.context.json()).error || message; } catch (e) { /* keep default */ }
      throw new Error(message);
    }
    return data;
  }

  const google = () => button("Continue with Google", async () => {
    check(await sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo: location.origin + location.pathname } }));
  }, "wide");

  function signIn() {
    const bot = captcha();
    screen("Sign in",
      form([
        field("Email or username", { name: "identifier", required: true, autocomplete: "username" }),
        field("Password", { name: "password", type: "password", required: true, autocomplete: "current-password" }),
        bot.el,
      ], "Sign in", async (v) => {
        const captchaToken = bot.token();
        try {
          const id = v.identifier.trim();
          if (id.indexOf("@") > 0) {
            check(await sb.auth.signInWithPassword({ email: id, password: v.password, options: { captchaToken } }));
          } else {
            const s = await callFunction("login", { identifier: id, password: v.password, captchaToken });
            check(await sb.auth.setSession({ access_token: s.access_token, refresh_token: s.refresh_token }));
          }
          await start();
        } finally { bot.reset(); }
      }),
      google(),
      h("div", { class: "row between" }, link("Create account", signUp), link("Forgot password?", forgot)));
  }

  function signUp() {
    const bot = captcha();
    screen("Create account",
      form([
        field("Username", { name: "username", required: true, pattern: "@?[A-Za-z][A-Za-z0-9_]{3,23}", autocomplete: "username", title: "4-24 characters: a-z, 0-9, _" }),
        field("Nickname", { name: "nickname", required: true, maxlength: "40", autocomplete: "nickname" }),
        field("Email", { name: "email", type: "email", required: true, autocomplete: "email" }),
        field("Password (at least 10 characters)", { name: "password", type: "password", required: true, minlength: "10", autocomplete: "new-password" }),
        agreement(),
        bot.el,
      ], "Sign up", async (v) => {
        if (!v.agree) throw new Error("Accept the Terms of Service and Privacy Policy");
        const captchaToken = bot.token();
        try {
          const { data, error } = await sb.auth.signUp({
            email: v.email.trim(), password: v.password,
            options: {
              captchaToken, emailRedirectTo: location.origin + location.pathname,
              data: { username: v.username, nickname: v.nickname, terms: TERMS_VERSION },
            },
          });
          if (error) throw new Error(error.message);
          if (data.session) await start();
          else screen("Check your email",
            h("p", {}, "We sent a confirmation link to " + v.email.trim() + ". Open it in this browser."),
            link("Back to sign in", signIn));
        } finally { bot.reset(); }
      }),
      google(),
      link("I already have an account", signIn));
  }

  function forgot() {
    const bot = captcha();
    screen("Reset password",
      form([field("Email", { name: "email", type: "email", required: true }), bot.el], "Send link", async (v) => {
        try {
          check(await sb.auth.resetPasswordForEmail(v.email.trim(), { captchaToken: bot.token(), redirectTo: location.origin + location.pathname }));
          toast("If this email is registered, a link is on its way");
        } finally { bot.reset(); }
      }),
      link("Back to sign in", signIn));
  }

  function newPassword() {
    screen("New password",
      form([field("New password (at least 10 characters)", { name: "password", type: "password", required: true, minlength: "10", autocomplete: "new-password" })],
        "Save", async (v) => {
          check(await sb.auth.updateUser({ password: v.password }));
          toast("Password changed");
          location.replace(location.pathname);
        }),
      link("Sign out", signOut));
  }

  async function mfaChallenge(then) {
    const { data, error } = await sb.auth.mfa.listFactors();
    if (error) throw new Error(error.message);
    const factor = data.totp.find((f) => f.status === "verified");
    screen("Two-factor code",
      form([field("6-digit code from Google Authenticator", { name: "code", inputmode: "numeric", pattern: "[0-9]{6}", required: true, autocomplete: "one-time-code" })],
        "Verify", async (v) => {
          check(await sb.auth.mfa.challengeAndVerify({ factorId: factor.id, code: v.code }));
          await then();
        }),
      link("Sign out", signOut));
  }

  function completeProfile(user) {
    const meta = user.user_metadata || {};
    const isGoogle = !(user.identities || []).some((i) => i.provider === "email");
    const bot = captcha();
    let passwordSaved = false;
    const agree = agreement();
    if (meta.terms === TERMS_VERSION) agree.querySelector("input").checked = true; // ticked when signing up
    screen("Finish your profile",
      form([
        field("Username", { name: "username", required: true, value: meta.username || "", autocomplete: "username" }),
        field("Nickname", { name: "nickname", required: true, maxlength: "40", value: meta.nickname || meta.full_name || "" }),
        isGoogle ? field("Password (at least 10 characters)", { name: "password", type: "password", required: true, minlength: "10", autocomplete: "new-password" }) : null,
        agree,
        bot.el,
      ], "Continue", async (v) => {
        if (!v.agree) throw new Error("Accept the Terms of Service and Privacy Policy");
        const captchaToken = bot.token();
        try {
          if (isGoogle && !passwordSaved) {
            const { error } = await sb.auth.updateUser({ password: v.password });
            if (error && error.code !== "same_password") throw new Error(error.message);
            passwordSaved = true;
          }
          await callFunction("complete-profile", { username: v.username, nickname: v.nickname, captchaToken, terms: TERMS_VERSION });
          await start();
        } finally { bot.reset(); }
      }),
      link("Sign out", signOut));
  }

  // A banned or deleted account sees why, and can write to support.
  function blockedScreen(me) {
    const b = me.blocked;
    const deleted = b.kind === "deleted";
    screen(deleted ? "Account deleted" : "Account banned",
      h("p", {}, deleted ? (b.self ? "You deleted this account. Support can restore it." : "This account was deleted by the TelteMedia team.")
        : "This account is banned " + (b.until ? "until " + new Date(b.until).toLocaleString("en-GB") : "permanently") + "."),
      b.reason ? h("p", {}, "Reason: " + b.reason) : null,
      h("p", {}, "To appeal or ask for help, write to support and name your username: @" + me.username + "."),
      h("a", { class: "btn primary wide", href: cfg.supportUrl, target: "_blank", rel: "noopener noreferrer" }, "Contact support"),
      button("Check again", start, "wide"),
      link("Sign out", signOut));
  }

  // ---------- device ----------
  function deviceName() {
    const ua = navigator.userAgent;
    const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac/.test(ua) ? "macOS" : "Linux";
    const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : "Safari";
    return browser + " on " + os;
  }

  async function localDevice(userId) {
    let local = await load("device:" + userId);
    if (!local) {
      const pair = await C.newPair(false);
      local = { secret: C.b64(C.random(32)), privateKey: pair.privateKey, publicKey: await C.exportPublic(pair.publicKey) };
      await save("device:" + userId, local);
    }
    return local;
  }

  async function deviceStep(me) {
    const local = await localDevice(me.id);
    const device = await rpc("register_device", {
      p_secret_hash: await C.sha256hex(local.secret), p_name: deviceName(), p_public_key: local.publicKey,
    });

    if (!me.public_key) {
      if (device.approved) return keySetup(me, local, device);
      return resetScreen(me, "This account has no encryption keys yet.");
    }
    if (device.approved) {
      if (local.identity && local.identityPublic === me.public_key) return window.TelteApp.start(me, device, local);
      if (device.transfer) {
        try {
          local.identity = await C.unwrapOnDevice(device.transfer, local.privateKey, local.publicKey, me.id);
          local.identityPublic = me.public_key;
          await save("device:" + me.id, local);
          return window.TelteApp.start(me, device, local);
        } catch (e) { console.error(e); }
      }
      return pending(me, local, "Enter your recovery password to unlock your messages on this device.", false, device.code_ok);
    }
    const state = await rpc("login_code_state");
    if (state.required) return codeScreen(me, local, state.sender);
    return pending(me, local, "Approve this device from one you already use (Settings → Devices), or enter your recovery password.", true);
  }

  const registerArgs = async (local) => ({ p_secret_hash: await C.sha256hex(local.secret), p_name: deviceName(), p_public_key: local.publicKey });
  // Waits for the owner to approve this device by hand.
  function waitForApproval(local) {
    clearTimeout(timer);
    const wait = async () => {
      try {
        const d = await rpc("register_device", await registerArgs(local));
        if (d.approved) return start();
      } catch (e) { console.error(e); }
      timer = setTimeout(wait, 5000);
    };
    timer = setTimeout(wait, 5000);
  }

  // ---------- login code ----------
  let codeSent = false;  // one automatic code per page load
  async function sendCode() {
    await rpc("request_login_code");
    codeSent = true;
    callFunction("tasks", { action: "code" }).catch(console.warn); // a notification for the owner device
  }
  function codeScreen(me, local, sender) {
    const from = sender ? "@" + sender.username : "TelteMedia security";
    screen("Login code",
      sender ? h("div", { class: "profile-head" }, avatar(sender, "big"), h("strong", {}, sender.nickname), h("small", {}, from)) : null,
      h("p", {}, "A 6-digit code from " + from + " was sent to your owner device. Open TelteMedia there and type the code here."),
      form([field("Login code", { name: "code", inputmode: "numeric", pattern: "[0-9]{6}", maxlength: "6", required: true, autocomplete: "one-time-code" })], "Confirm", async (v) => {
        const result = await rpc("confirm_login_code", { p_code: v.code });
        if (result === "wrong") throw new Error("Wrong code");
        if (result !== "ok") throw new Error("This code no longer works. Send a new one");
        await start();
      }),
      button("Send a new code", async () => { await sendCode(); toast("Code sent"); }, "wide"),
      h("div", { class: "row between" }, link("I do not have my owner device", () => lostOwner(me, local)), link("Sign out", signOut)));
    if (!codeSent) sendCode().catch(fail);
    waitForApproval(local);
  }

  // Without the owner device: a code from the account email plus the recovery password.
  async function lostOwner(me, local) {
    const { data: { user } } = await sb.auth.getUser();
    const bot = captcha();
    let sent = false, confirmed = false;
    screen("Without the owner device",
      h("p", {}, "We send a one-time code to " + user.email + ". Together with your recovery password it makes this device the new owner device."),
      form([bot.el], "Email me a code", async () => {
        try {
          check(await sb.auth.signInWithOtp({ email: user.email, options: { shouldCreateUser: false, captchaToken: bot.token() } }));
          sent = true;
          toast("Code sent");
        } finally { bot.reset(); }
      }),
      form([
        field("Code from the email", { name: "code", inputmode: "numeric", required: true, autocomplete: "one-time-code" }),
        field("Recovery password", { name: "password", type: "password", required: true, autocomplete: "off" }),
      ], "Unlock", async (v) => {
        if (!sent) throw new Error("Request a code first");
        // Check the password first, so that a typing mistake does not use up the email code.
        const opened = await C.openBackup(await rpc("get_backup"), v.password, me.id, me.public_key);
        if (!confirmed) {
          check(await sb.auth.verifyOtp({ email: user.email, token: v.code.trim(), type: "email" }));
          confirmed = true;
        }
        const finish = async () => {
          await rpc("register_device", await registerArgs(local));
          await rpc("recover_device", { p_token: opened.token });
          local.identity = opened.privateKey;
          local.identityPublic = me.public_key;
          await save("device:" + me.id, local);
          await start();
        };
        const { data } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
        if (data.nextLevel === "aal2" && data.currentLevel !== "aal2") await mfaChallenge(finish);
        else await finish();
      }),
      h("div", { class: "row between" }, link("I lost my recovery password", () => resetScreen(me)), link("Back", start)));
  }

  // loggedIn: the device already passed the login code. It only needs the key and must not take over ownership.
  async function pending(me, local, text, poll, loggedIn) {
    screen(poll ? "New device" : "Unlock messages",
      h("p", {}, text),
      poll ? h("p", { class: "code" }, "Device code: ", h("strong", {}, await C.fingerprint(local.publicKey))) : null,
      form([field("Recovery password", { name: "password", type: "password", required: true, autocomplete: "off" })], "Unlock", async (v) => {
        const backup = await rpc("get_backup");
        const opened = await C.openBackup(backup, v.password, me.id, me.public_key);
        if (!loggedIn) await rpc("recover_device", { p_token: opened.token });
        local.identity = opened.privateKey;
        local.identityPublic = me.public_key;
        await save("device:" + me.id, local);
        await start();
      }),
      h("div", { class: "row between" }, link("I lost my recovery password", () => resetScreen(me)), link("Sign out", signOut)));
    if (poll) waitForApproval(local);
  }

  function keySetup(me, local, device) {
    screen("Protect your messages",
      h("p", {}, "Create a recovery password. It encrypts the backup of your message key. We cannot restore it: if you lose it and all your devices, old messages are gone."),
      form([
        field("Recovery password (at least 10 characters)", { name: "a", type: "password", required: true, minlength: "10", autocomplete: "new-password" }),
        field("Repeat it", { name: "b", type: "password", required: true, minlength: "10", autocomplete: "new-password" }),
      ], "Turn on encryption", async (v) => {
        if (v.a !== v.b) throw new Error("Passwords do not match");
        const id = await C.createIdentity(v.a, me.id);
        await rpc("init_keys", { p_public: id.publicKey, p_backup: id.backup, p_recovery_hash: id.recoveryHash });
        local.identity = id.privateKey;
        local.identityPublic = id.publicKey;
        await save("device:" + me.id, local);
        me.public_key = id.publicKey;
        window.TelteApp.start(me, device, local);
      }),
      link("Sign out", signOut));
  }

  async function resetScreen(me, intro) {
    const { data: { user } } = await sb.auth.getUser();
    const bot = captcha();
    let sent = false;
    screen("Reset encryption",
      h("p", {}, intro || "This removes all other devices and your old keys. You will not be able to read old encrypted messages."),
      h("p", {}, "To confirm, we send a one-time code to " + user.email + "."),
      form([bot.el], "Email me a code", async () => {
        try {
          check(await sb.auth.signInWithOtp({ email: user.email, options: { shouldCreateUser: false, captchaToken: bot.token() } }));
          sent = true;
          toast("Code sent");
        } finally { bot.reset(); }
      }),
      form([field("Code from the email", { name: "code", inputmode: "numeric", required: true, autocomplete: "one-time-code" })], "Confirm and reset", async (v) => {
        if (!sent) throw new Error("Request a code first");
        check(await sb.auth.verifyOtp({ email: user.email, token: v.code.trim(), type: "email" }));
        const finish = async () => {
          await rpc("register_device", await deviceArgs(user.id));
          await rpc("reset_keys");
          await start();
        };
        const { data } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
        if (data.nextLevel === "aal2" && data.currentLevel !== "aal2") await mfaChallenge(finish);
        else await finish();
      }),
      h("div", { class: "row between" }, link("Back", start), link("Sign out", signOut)));
  }
  async function deviceArgs(userId) {
    const local = await localDevice(userId);
    return { p_secret_hash: await C.sha256hex(local.secret), p_name: deviceName(), p_public_key: local.publicKey };
  }

  // ---------- router ----------
  let recovering = false;
  async function start() {
    clearTimeout(timer);
    try {
      const { data: { session } } = await sb.auth.getSession();
      if (!session) return signIn();
      if (recovering) return newPassword();
      const level = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
      if (level.error) throw new Error(level.error.message);
      if (level.data.nextLevel === "aal2" && level.data.currentLevel !== "aal2") return mfaChallenge(start);
      const me = await rpc("get_me");
      if (!me) return completeProfile(session.user);
      if (me.blocked) return blockedScreen(me);
      return await deviceStep(me);
    } catch (e) {
      fail(e);
      screen("Cannot connect", h("p", {}, e.message), button("Try again", start, "primary wide"), link("Sign out", signOut));
    }
  }

  window.TelteAuth = { start, signOut, save, callFunction };

  if (/REPLACE_ME|YOUR-PROJECT/.test(cfg.supabaseUrl + cfg.supabaseKey + cfg.turnstileSiteKey)) {
    screen("Setup needed", h("p", {}, "Fill in config.js with your Supabase URL, publishable key and Turnstile site key."));
  } else if (!window.crypto || !window.crypto.subtle) {
    screen("Not supported", h("p", {}, "Open TelteMedia over HTTPS in an up-to-date browser."));
  } else {
    sb.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY") { recovering = true; setTimeout(newPassword, 0); }
      if (event === "SIGNED_OUT" && window.TelteApp.running()) setTimeout(() => location.reload(), 0);
    });
    document.addEventListener("DOMContentLoaded", start);
  }
})();
