// End-to-end encryption. Web Crypto only: ECDH P-256 + HKDF-SHA256 + AES-256-GCM.
(function (global) {
  "use strict";
  const subtle = global.crypto.subtle;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const EC = { name: "ECDH", namedCurve: "P-256" };
  const ITERATIONS = 600000;

  const random = (n) => global.crypto.getRandomValues(new Uint8Array(n));
  function b64(buf) {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
  const sha256hex = async (text) => hex(await subtle.digest("SHA-256", enc.encode(text)));

  async function seal(key, bytes, aad) {
    const iv = random(12);
    const data = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, bytes);
    return { iv: b64(iv), data: b64(data) };
  }
  const open = (key, iv, data, aad) =>
    subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: enc.encode(aad) }, key, unb64(data));
  const pack = (s) => s.iv + "." + s.data;
  function unpack(text) {
    const [iv, data] = String(text).split(".");
    return { iv, data };
  }

  const newPair = (extractable) => subtle.generateKey(EC, extractable, ["deriveBits"]);
  const exportPublic = async (key) => b64(await subtle.exportKey("raw", key));
  const importPublic = (text) => subtle.importKey("raw", unb64(text), EC, false, []);
  const importPrivate = (pkcs8) => subtle.importKey("pkcs8", pkcs8, EC, false, ["deriveBits"]);

  async function hkdfKey(material, info) {
    const base = await subtle.importKey("raw", material, "HKDF", false, ["deriveKey", "deriveBits"]);
    const params = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode(info) };
    return {
      aes: () => subtle.deriveKey(params, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
      bits: () => subtle.deriveBits(params, base, 256),
    };
  }
  async function sharedKey(privateKey, publicText, info) {
    const bits = await subtle.deriveBits({ name: "ECDH", public: await importPublic(publicText) }, privateKey, 256);
    return (await hkdfKey(bits, info)).aes();
  }

  async function passwordKeys(password, salt) {
    const base = await subtle.importKey("raw", enc.encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
    const master = await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS }, base, 256);
    const aes = await (await hkdfKey(master, "telte-backup-key")).aes();
    const token = hex(await (await hkdfKey(master, "telte-recovery-token")).bits());
    return { aes, token };
  }

  // New account identity. Returns what the server may store (encrypted) and the raw private key for this device.
  async function createIdentity(recoveryPassword, userId) {
    const pair = await newPair(true);
    const pkcs8 = await subtle.exportKey("pkcs8", pair.privateKey);
    const publicKey = await exportPublic(pair.publicKey);
    const salt = random(16);
    const { aes, token } = await passwordKeys(recoveryPassword, salt);
    const sealed = await seal(aes, pkcs8, "backup|" + userId + "|" + publicKey);
    return {
      publicKey,
      privateKey: await importPrivate(pkcs8),
      backup: JSON.stringify({ v: 1, salt: b64(salt), ...sealed }),
      recoveryHash: await sha256hex(token),
    };
  }

  async function openBackup(backupText, recoveryPassword, userId, publicKey) {
    const backup = JSON.parse(backupText);
    const { aes, token } = await passwordKeys(recoveryPassword, unb64(backup.salt));
    let pkcs8;
    try {
      pkcs8 = await open(aes, backup.iv, backup.data, "backup|" + userId + "|" + publicKey);
    } catch (e) {
      throw new Error("Wrong recovery password");
    }
    return { pkcs8, token, privateKey: await importPrivate(pkcs8) };
  }

  // Device approval: the identity key travels encrypted to the new device's own key.
  async function wrapForDevice(pkcs8, devicePublic, userId) {
    const eph = await newPair(false);
    const key = await sharedKey(eph.privateKey, devicePublic, "telte-device|" + userId);
    return JSON.stringify({ from: await exportPublic(eph.publicKey), ...(await seal(key, pkcs8, devicePublic)) });
  }
  async function unwrapOnDevice(transferText, devicePrivate, devicePublic, userId) {
    const t = JSON.parse(transferText);
    const key = await sharedKey(devicePrivate, t.from, "telte-device|" + userId);
    return importPrivate(await open(key, t.iv, t.data, devicePublic));
  }

  const keyAad = (chatId, epoch, userId) => ["chatkey", chatId, epoch, userId].join("|");
  async function wrapChatKeys(myPrivate, chatId, epoch, members) {
    const raw = random(32);
    const out = [];
    for (const m of members) {
      const kek = await sharedKey(myPrivate, m.public_key, "telte-chat|" + chatId);
      out.push({ user_id: m.id, public_key: m.public_key, wrapped: pack(await seal(kek, raw, keyAad(chatId, epoch, m.id))) });
    }
    return out;
  }
  async function unwrapChatKey(myPrivate, wrapperPublic, wrapped, chatId, epoch, userId) {
    const kek = await sharedKey(myPrivate, wrapperPublic, "telte-chat|" + chatId);
    const s = unpack(wrapped);
    const raw = await open(kek, s.iv, s.data, keyAad(chatId, epoch, userId));
    return subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }

  // Wraps an old chat key (which I can open) for somebody who joined the group later.
  async function rewrapChatKey(myPrivate, wrapperPublic, wrapped, chatId, epoch, myId, target) {
    const mine = await sharedKey(myPrivate, wrapperPublic, "telte-chat|" + chatId);
    const s = unpack(wrapped);
    const raw = await open(mine, s.iv, s.data, keyAad(chatId, epoch, myId));
    const kek = await sharedKey(myPrivate, target.public_key, "telte-chat|" + chatId);
    return pack(await seal(kek, raw, keyAad(chatId, epoch, target.user_id)));
  }

  // The extra data ties a ciphertext to its chat, topic, sender and key version, so it cannot be moved elsewhere.
  const messageAad = (m) => ["msg", m.chatId, m.topicId || "", m.senderId, m.epoch].join("|");
  async function encryptMessage(key, text, meta) {
    const s = await seal(key, enc.encode(text), messageAad(meta));
    return { body: s.data, iv: s.iv };
  }
  const decryptMessage = async (key, body, iv, meta) => dec.decode(await open(key, iv, body, messageAad(meta)));

  // Every file gets its own random key, which travels inside the message. Stored form: 12 bytes IV, then the ciphertext.
  async function encryptFile(bytes) {
    const raw = random(32), iv = random(12);
    const key = await subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt"]);
    const data = await subtle.encrypt({ name: "AES-GCM", iv }, key, bytes);
    return { key: b64(raw), blob: new Blob([iv, data], { type: "application/octet-stream" }) };
  }
  async function decryptFile(buffer, keyText) {
    const key = await subtle.importKey("raw", unb64(keyText), { name: "AES-GCM" }, false, ["decrypt"]);
    return subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(buffer, 0, 12) }, key, new Uint8Array(buffer, 12));
  }

  async function fingerprint(publicText) {
    const h = (await sha256hex(publicText)).slice(0, 20).toUpperCase();
    return h.match(/.{4}/g).join(" ");
  }

  global.TelteCrypto = {
    random, b64, unb64, sha256hex, newPair, exportPublic, createIdentity, openBackup, wrapForDevice, unwrapOnDevice,
    wrapChatKeys, unwrapChatKey, rewrapChatKey, encryptMessage, decryptMessage, fingerprint, encryptFile, decryptFile,
  };
})(typeof window !== "undefined" ? window : globalThis);
