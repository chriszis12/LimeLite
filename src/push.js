// Web Push: signs (VAPID, RFC 8292) and encrypts (aes128gcm, RFC 8291) a notification for one browser.
const enc = new TextEncoder();
export const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const EC = { name: "ECDH", namedCurve: "P-256" };
const hkdf = async (salt, ikm, info, len) => {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8));
};

export async function newKeys() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return { pub: b64u(await crypto.subtle.exportKey("raw", pair.publicKey)), jwk: await crypto.subtle.exportKey("jwk", pair.privateKey) };
}

// `fixed` ({pair, salt}) is only there so the example from the RFC can be checked
export async function encrypt(sub, text, fixed) {
  const theirs = unb64u(sub.p), auth = unb64u(sub.a);
  const pair = fixed ? fixed.pair : await crypto.subtle.generateKey(EC, true, ["deriveBits"]);
  const salt = fixed ? fixed.salt : crypto.getRandomValues(new Uint8Array(16));
  const ours = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const peer = await crypto.subtle.importKey("raw", theirs, EC, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, pair.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(enc.encode("WebPush: info\0"), theirs, ours), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0, ours.length]), ours, body);
}

async function token(keys, endpoint, contact) {
  const key = await crypto.subtle.importKey("jwk", keys.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (o) => b64u(enc.encode(JSON.stringify(o)));
  const head = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact });
  return head + "." + b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head)));
}

// only the browsers' own push services, so the server can't be pointed at anything else
const HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/;
export function validSub(s, extra) {
  try {
    const u = new URL(s.e);
    if (s.e.length > 1000 || !((u.protocol === "https:" && HOSTS.test(u.hostname) && !u.port) || (extra && u.host === extra))) return false;
    return unb64u(s.p).length === 65 && unb64u(s.a).length === 16;
  } catch {
    return false;
  }
}

// returns "ok", "gone" (the browser no longer wants notifications) or "fail"
export async function push(keys, sub, message, contact, ttl) {
  try {
    const res = await fetch(sub.e, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: {
        authorization: `vapid t=${await token(keys, sub.e, contact)}, k=${keys.pub}`,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(ttl),
        urgency: "high"
      },
      body: await encrypt(sub, JSON.stringify(message))
    });
    if (res.status === 404 || res.status === 410) return "gone";
    if (!res.ok) console.log("push refused", new URL(sub.e).hostname, res.status, (await res.text()).slice(0, 200));
    return res.ok ? "ok" : "fail";
  } catch (e) {
    console.log("push failed", String(e).slice(0, 200));
    return "fail";
  }
}
