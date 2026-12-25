// LimeLite worker: serves the static game and runs the WebSocket switchboard (lobbies, matchmaking, friends).
import { DurableObject } from "cloudflare:workers";
import community from "../public/community.json";
import { newKeys, push, validSub } from "./push.js";
import { PF } from "./profile.js";

const ID_RE = /^limelite-yard-[A-Z0-9]{4,10}$/;
const NEED = { "1v1": 2, "2v2": 4, "1v1r": 2, "1v1b": 2, "2v2b": 4 };
const FFA_MAX = 6;
const RANK_TICK = 2500;
const FR_TTL = 14 * 24 * 3600 * 1000; // pending friend requests expire after two weeks
const FR_MAX = 25;
const INV_TTL = 12 * 3600 * 1000; // an invite nobody answered is dropped after half a day
const AWAY = 5 * 60 * 1000; // someone who drops out (a phone in a pocket) keeps their place in the party this long
// these codes run the game. The key check at sign in makes sure it is really them
const ADMINS = ["YKZ95K", "EMNHC9"];
const SITE = "https://limelite.chriszis.workers.dev";
const codeOf = (id) => id.replace("limelite-yard-", "");
const sha = async (t) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join("");
// word filter for names and chat: undoes leet spelling, repeated letters and spacing tricks
const BAD_ANY=['nigger','nigga','faggot','retard','kike','chink','tranny','fuck','shit','bitch','cunt','whore','slut','asshole','pussy','penis','vagina','rapist','hitler','nazi','malaka','poutana','muie','pizda','dickhead','bigdick'];
const BAD_WORD=['ass','cum','cock','dick','fag','rape','tit','tits','porn','sex','kys','pula','futu','gamo','mouni','putsos','spic','coon'];
const unleet=s=>String(s||'').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[0134578@$!|]/g,c=>({0:'o',1:'i',3:'e',4:'a',5:'s',7:'t',8:'b','@':'a','$':'s','!':'i','|':'i'}[c]));
// each letter may be stretched (fuuuck) but doubled letters must stay doubled, so Niger is fine
const BAD_RE=BAD_ANY.map(w=>new RegExp(w.replace(/(.)\1*/g,(r,c)=>r.length>1?c+'{'+r.length+',}':c+'+')));
function isBadName(text){
  const t=unleet(text).replace(/scunthorpe/g,''),words=t.split(/[^a-z]+/).filter(Boolean),joined=words.join('');
  if(BAD_RE.some(r=>r.test(joined)))return true;
  return words.some(w=>BAD_WORD.includes(w))||BAD_WORD.includes(joined);
}
function censor(text){
  const out=String(text||'').split(/(\s+)/).map(w=>w.trim()&&isBadName(w)?'*'.repeat(Math.min(w.length,6)):w).join('');
  // words spelled out with spaces slip past the per-word check
  return isBadName(out.replace(/\*/g,' ').replace(/(?<=\b\w)\s+(?=\w\b)/g,''))?'***':out;
}
const cleanName = (n) => {
  const v = String(n || "").replace(/[^\w \-.]/g, "").slice(0, 16);
  return isBadName(v) ? "Player" : v;
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      return new Response("ok", { headers: { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" } });
    }
    if (url.pathname === "/ws") {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      const id = env.SWITCHBOARD.idFromName("limelite-switchboard");
      return env.SWITCHBOARD.get(id).fetch(request);
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405 });
    }
    if (url.pathname === "/app.webmanifest" && url.searchParams.has("me")) {
      // iPhones give the Home Screen app its own empty storage, so its start link carries the player over
      const me = url.searchParams.get("me");
      const base = await (await env.ASSETS.fetch(new URL("/app.webmanifest", url))).json();
      if (/^[A-Z0-9]{4,10}\.[a-z0-9]{20,40}$/.test(me)) base.start_url = "/?me=" + me;
      return new Response(JSON.stringify(base), { headers: { "content-type": "application/manifest+json", "cache-control": "no-store" } });
    }
    return env.ASSETS.fetch(request);
  }
};

export class Switchboard extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Hot-path caches: the relay runs for every game packet, so avoid a storage read and a scan over
    // every socket per message. Rebuilt lazily after hibernation (storage / getWebSockets stay the source of truth).
    this.byId = new Map();
    this.links = new Map();
    this.waiting = new Map(); // invites waiting for the other player's screen to say it showed them
    this.rates = new Map();
  }
  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    if (this.ctx.getWebSockets().length >= Number(this.env.MAX_CLIENTS || 400)) {
      return new Response("Server full", { status: 503 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: null, tokens: 200, last: Date.now(), queue: null });
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, raw) {
    const state = ws.deserializeAttachment() || { id: null, tokens: 200, last: Date.now(), queue: null };
    const now = Date.now();
    state.tokens = Math.min(200, state.tokens + (now - state.last) * 0.12);
    state.last = now;
    if (--state.tokens < 0) {
      ws.serializeAttachment(state);
      return;
    }
    ws.serializeAttachment(state);
    if ((typeof raw === "string" ? raw.length : raw.byteLength) > 128 * 1024) {
      ws.close(1009, "Message too large");
      return;
    }
    let message;
    try {
      message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    if (!message || typeof message.k !== "string") return;
    if (message.k === "p") {
      if (typeof message.n === "number") this.send(ws, { k: "q", n: message.n });
      return;
    }
    if (message.k === "nm") {
      if (typeof message.n === "string") {
        state.nm = message.n.replace(/[^\w \-.]/g, "").slice(0, 16);
        ws.serializeAttachment(state);
      }
      return;
    }
    if (message.k === "w") {
      if (!Array.isArray(message.ids)) return;
      const names = {};
      const online = new Set();
      for (const socket of this.ctx.getWebSockets()) {
        const st = this.clientState(socket);
        if (st.id) {
          online.add(st.id);
          if (st.nm) names[st.id] = st.nm;
        }
      }
      const on = message.ids.slice(0, 60).filter((id) => typeof id === "string" && ID_RE.test(id) && online.has(id));
      const nm = {};
      for (const id of on) if (names[id]) nm[id] = names[id];
      this.send(ws, { k: "o", on, nm });
      return;
    }
    if (message.k === "reg") {
      if (state.id || typeof message.id !== "string" || !ID_RE.test(message.id)) {
        ws.close(1008, "Invalid player ID");
        return;
      }
      // a code that has friends or notifications belongs to the browser that made it
      const kh = typeof message.key === "string" && /^[a-z0-9]{20,40}$/.test(message.key) ? await sha(message.key) : null;
      const owner = await this.ctx.storage.get("key:" + message.id);
      if (owner && owner !== kh) {
        this.send(ws, { k: "taken", why: "key" });
        return;
      }
      const boss = ADMINS.includes(codeOf(message.id));
      if (!boss && ((await this.ctx.storage.get("ban:" + message.id)) || (kh && (await this.ctx.storage.get("bank:" + kh))))) {
        this.send(ws, { k: "banned" });
        ws.close(1008, "banned");
        return;
      }
      const old = this.peer(message.id);
      if (old) {
        // Same client coming back after a network blip or phone sleep: its dead socket can linger for minutes,
        // so a matching token lets the new socket take the id over instead of being refused.
        const os = this.clientState(old);
        if (typeof message.tok === "string" && message.tok && os.tok === message.tok) {
          os.id = null;
          os.queue = null;
          old.serializeAttachment(os);
          this.byId.delete(message.id);
          try { old.close(1000, "replaced"); } catch {}
        } else if (kh && os.kh === kh && message.own) {
          // the same player opened the game somewhere else (a reopened tab, or the Home Screen app)
          os.id = null;
          os.queue = null;
          old.serializeAttachment(os);
          this.byId.delete(message.id);
          this.send(old, { k: "moved" });
          try { old.close(1000, "moved"); } catch {}
        } else {
          this.send(ws, { k: "taken", why: kh && os.kh === kh ? "live" : "key" });
          return;
        }
      }
      state.tok = typeof message.tok === "string" ? message.tok.slice(0, 32) : null;
      state.id = message.id;
      state.kh = kh;
      state.own = !!owner;
      state.adm = false;
      if (typeof message.nm === "string") state.nm = message.nm.replace(/[^\w \-.]/g, "").slice(0, 16);
      ws.serializeAttachment(state);
      this.byId.set(state.id, ws);
      if (boss && (await this.claim(ws, state))) {
        state.adm = true;
        ws.serializeAttachment(state);
      }
      await this.ctx.storage.delete("gone:" + state.id);
      // the same page coming back keeps its party, a freshly loaded page has to join again
      const cids = [];
      if (message.res) {
        for (const [key, link] of await this.linksOf(state.id)) {
          cids.push(key.slice(5));
          this.send(this.peer(link.a === state.id ? link.b : link.a), { k: "bk", from: state.id, cid: key.slice(5) });
        }
      } else await this.dropLinks(state.id, "re");
      this.send(ws, { k: "ok", cids, adm: state.adm ? 1 : 0 });
      await this.deliverFriends(ws, state.id);
      return;
    }
    if (!state.id) return;
    if (message.k === "adm") {
      if (state.adm) await this.admin(ws, state, message);
      return;
    }
    if (message.k === "by") {
      // the page is being closed on purpose
      await this.dropLinks(state.id);
      return;
    }
    if (message.k === "fl" || message.k === "ps" || message.k === "pu" || message.k === "vk" || message.k === "inv" || message.k === "ia" || message.k === "ivd") {
      await this.social(ws, state, message);
      return;
    }
    if (message.k === "pf") {
      await this.profile(ws, state, message);
      return;
    }
    if (message.k === "fs") {
      // search online players by display name; the code tells same-named players apart
      const q = cleanName(message.q).toLowerCase().trim();
      const res = [];
      if (q.length >= 2) {
        for (const socket of this.ctx.getWebSockets()) {
          const st = this.clientState(socket);
          if (!st.id || st.id === state.id || !st.nm) continue;
          if (st.nm.toLowerCase().includes(q)) res.push({ id: st.id, nm: st.nm });
          if (res.length >= 12) break;
        }
      }
      this.send(ws, { k: "fsr", q, res });
      return;
    }
    if (message.k === "fr") {
      const to = message.to;
      if (typeof to !== "string" || !ID_RE.test(to) || to === state.id) return;
      const key = "fr:" + to;
      const now = Date.now();
      let fresh = false;
      await this.claim(ws, state);
      let list = ((await this.ctx.storage.get(key)) || []).filter((r) => now - r.t < FR_TTL);
      if (!list.some((r) => r.from === state.id)) {
        if (list.length >= FR_MAX) {
          this.send(ws, { k: "frs", to, ok: false, why: "full" });
          return;
        }
        fresh = true;
        list.push({ from: state.id, nm: cleanName(state.nm), t: now });
        await this.ctx.storage.put(key, list);
      }
      const target = this.peer(to);
      if (target) this.send(target, { k: "fri", from: state.id, nm: cleanName(state.nm) });
      this.send(ws, { k: "frs", to, ok: true });
      if (fresh && this.allow("fr:" + state.id, 10, 3600e3) && !(await this.seen(target, to, state.id))) await this.notify(to, { t: "fr", from: codeOf(state.id), nm: cleanName(state.nm) });
      return;
    }
    if (message.k === "fy" || message.k === "fn") {
      // accept (fy) or decline (fn) a request from `from`
      const from = message.from;
      if (typeof from !== "string" || !ID_RE.test(from)) return;
      const key = "fr:" + state.id;
      const list = (await this.ctx.storage.get(key)) || [];
      if (!list.some((r) => r.from === from)) return;
      const left = list.filter((r) => r.from !== from);
      if (left.length) await this.ctx.storage.put(key, left);
      else await this.ctx.storage.delete(key);
      if (message.k === "fy") {
        await this.claim(ws, state);
        const note = { id: state.id, nm: cleanName(state.nm) };
        const target = this.peer(from);
        if (target) this.send(target, { k: "fra", list: [note] });
        else {
          const ak = "fa:" + from;
          const acc = ((await this.ctx.storage.get(ak)) || []).filter((r) => r.id !== state.id).slice(-30);
          acc.push(note);
          await this.ctx.storage.put(ak, acc);
          await this.notify(from, { t: "fa", from: codeOf(state.id), nm: note.nm });
        }
      }
      return;
    }
    if (message.k === "cm" || message.k === "cv" || message.k === "cs") {
      await this.community(ws, state, message);
      return;
    }
    if (message.k === "q") {
      this.unqueue(ws, state);
      if (message.mode === "ffa") {
        this.freeForAll(ws, state, message);
        return;
      }
      if (!NEED[message.mode]) return;
      const size = message.size === 2 ? 2 : 1;
      if (message.mode.startsWith("1v1") && size > 1) {
        this.send(ws, { k: "qn", why: "party" });
        return;
      }
      const rt = Math.max(0, Math.min(9999, Math.round(Number(message.rt) || 0)));
      state.queue = { mode: message.mode, size, rt, t: Date.now() };
      ws.serializeAttachment(state);
      const queued = this.queued(message.mode);
      this.send(ws, { k: "qa", mode: message.mode, n: queued.reduce((sum, item) => sum + item.state.queue.size, 0) });
      if (message.mode === "1v1r") {
        // ranked: pair by rating; the allowed gap widens the longer someone waits (see alarm)
        while (this.tryRanked(this.queued("1v1r")));
        if (this.queued("1v1r").length) await this.wakeAt(Date.now() + RANK_TICK);
      } else this.tryMatch(message.mode, queued);
      return;
    }
    if (message.k === "qc") {
      this.unqueue(ws, state);
      this.send(ws, { k: "qx" });
      return;
    }
    const cid = typeof message.cid === "string" ? message.cid.slice(0, 32) : "";
    if (message.k === "c") {
      const target = typeof message.to === "string" && message.to !== state.id ? this.peer(message.to) : null;
      if (!target) {
        this.send(ws, { k: "nf", cid });
        return;
      }
      const link = { a: state.id, b: message.to };
      this.links.set(cid, link);
      await this.ctx.storage.put(`link:${cid}`, link);
      this.send(target, { k: "c", from: state.id, cid });
      return;
    }
    if (message.k === "a" || message.k === "d" || message.k === "x") {
      await this.relayLinked(ws, state.id, message, cid);
    }
  }
  async webSocketClose(ws, code, reason) {
    const state = this.clientState(ws);
    this.unqueue(ws, state);
    if (!state.id) return;
    if (this.byId.get(state.id) === ws) this.byId.delete(state.id);
    const links = await this.linksOf(state.id);
    if (links.length && !this.ctx.getWebSockets().some((w) => w !== ws && this.clientState(w).id === state.id)) {
      const t = Date.now();
      await this.ctx.storage.put("gone:" + state.id, t);
      for (const [key, link] of links) this.send(this.peer(link.a === state.id ? link.b : link.a), { k: "aw", from: state.id, cid: key.slice(5) });
      await this.wakeAt(t + AWAY);
    }
    if (code >= 1e3 && code < 5e3 && ![1004, 1005, 1006, 1015].includes(code)) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  }
  async linksOf(id) {
    return [...(await this.ctx.storage.list({ prefix: "link:" }))].filter(([, l]) => l.a === id || l.b === id);
  }
  async dropLinks(id, why) {
    for (const [key, link] of await this.linksOf(id)) {
      this.links.delete(key.slice(5));
      await this.ctx.storage.delete(key);
      this.send(this.peer(link.a === id ? link.b : link.a), { k: "x", from: id, cid: key.slice(5), why });
    }
  }
  async wakeAt(t) {
    const set = await this.ctx.storage.getAlarm();
    if (set == null || set > t) await this.ctx.storage.setAlarm(t);
  }
  webSocketError(ws) {
    ws.close(1011, "WebSocket error");
  }
  async deliverFriends(ws, id) {
    // requests waiting for this player, and accepts of requests they sent while offline
    const now = Date.now();
    const reqs = ((await this.ctx.storage.get("fr:" + id)) || []).filter((r) => now - r.t < FR_TTL);
    if (reqs.length) this.send(ws, { k: "frl", list: reqs.map((r) => ({ from: r.from, nm: r.nm })) });
    const acc = (await this.ctx.storage.get("fa:" + id)) || [];
    if (acc.length) {
      this.send(ws, { k: "fra", list: acc });
      await this.ctx.storage.delete("fa:" + id);
    }
    const inv = ((await this.ctx.storage.get("iv:" + id)) || []).filter((r) => now - r.t < INV_TTL);
    if (inv.length) this.send(ws, { k: "ivl", list: inv.map((r) => ({ ...r, ago: now - r.t })) });
  }
  // at most `n` times per `ms`
  allow(key, n, ms) {
    const now = Date.now();
    if (this.rates.size > 2000) for (const [k, r] of this.rates) if (now > r.end) this.rates.delete(k);
    let r = this.rates.get(key);
    if (!r || now > r.end) this.rates.set(key, (r = { n: 0, end: now + ms }));
    return ++r.n <= n;
  }
  // from now on only the browser with this key can use the code
  async claim(ws, state) {
    if (state.own) return true;
    if (!state.kh) return false;
    await this.ctx.storage.put("key:" + state.id, state.kh);
    state.own = true;
    ws.serializeAttachment(state);
    return true;
  }
  // did the player's open game put it on screen? A phone in a pocket can look connected for minutes, so ask
  seen(target, to, from) {
    if (!target) return Promise.resolve(false);
    const key = to + "|" + from;
    return new Promise((done) => {
      const t = setTimeout(() => { this.waiting.delete(key); done(false); }, 3500);
      this.waiting.set(key, () => { clearTimeout(t); this.waiting.delete(key); done(true); });
    });
  }
  async keys() {
    let keys = await this.ctx.storage.get("vapid");
    if (!keys) await this.ctx.storage.put("vapid", (keys = await newKeys()));
    return keys;
  }
  // sends a notification to every device this player turned them on for
  async notify(id, message) {
    const key = "ps:" + id, subs = (await this.ctx.storage.get(key)) || [];
    if (!subs.length || !this.allow("to:" + id, 30, 3600e3)) return false;
    const keys = await this.keys();
    const res = await Promise.all(subs.map((s) => push(keys, s, { ...message, at: Date.now() }, SITE, message.t === "inv" ? 1800 : 86400)));
    if (res.includes("gone")) {
      const gone = subs.filter((_, i) => res[i] === "gone").map((s) => s.e), left = ((await this.ctx.storage.get(key)) || []).filter((s) => !gone.includes(s.e));
      if (left.length) await this.ctx.storage.put(key, left);
      else await this.ctx.storage.delete(key);
    }
    return res.includes("ok");
  }
  // friend lists, notifications and party invites
  // what the account has earned and chosen, the same on every device and in LimeLite Royale. Only the holder of the key gets here
  async profile(ws, state, message) {
    const key = "pf:" + state.id, had = state.own ? await this.ctx.storage.get(key) : null;
    if (!message.p) {
      this.send(ws, { k: "pf", p: had || null });
      return;
    }
    if (!this.allow("pf:" + state.id, 30, 60e3)) return;
    const mine = PF.clean(message.p);
    mine.t = Math.min(mine.t, Date.now());
    const p = had ? PF.merge(had, mine) : mine;
    if (JSON.stringify(p) !== JSON.stringify(had)) {
      if (!(await this.claim(ws, state))) return;
      await this.ctx.storage.put(key, p);
    }
    if (message.ask || JSON.stringify(p) !== JSON.stringify(mine)) this.send(ws, { k: "pf", p });
  }
  async social(ws, state, message) {
    const store = this.ctx.storage, me = state.id;
    if (message.k === "vk") {
      this.send(ws, { k: "vk", key: (await this.keys()).pub });
      return;
    }
    if (message.k === "ia") {
      // "I showed the invite or request from this player"
      if (typeof message.from === "string") this.waiting.get(me + "|" + message.from)?.();
      return;
    }
    if (message.k === "ivd") {
      const list = (await store.get("iv:" + me)) || [], left = list.filter((r) => r.from !== message.from);
      if (left.length) await store.put("iv:" + me, left);
      else if (list.length) await store.delete("iv:" + me);
      return;
    }
    if (message.k === "fl") {
      if (message.get) {
        this.send(ws, { k: "fls", list: (state.own && (await store.get("fl:" + me))) || [] });
        return;
      }
      if (!Array.isArray(message.list)) return;
      const list = message.list.slice(0, 60).filter((f) => f && typeof f.c === "string" && ID_RE.test("limelite-yard-" + f.c)).map((f) => ({ c: f.c, n: cleanName(f.n) }));
      const old = await store.get("fl:" + me), at = Math.min(Date.now(), Number(message.t) || 0), was = (await store.get("ft:" + me)) || 0;
      if (state.own && old && at < was) {
        this.send(ws, { k: "fls", list: old, t: was }); // changed somewhere else since
        return;
      }
      if (!list.length && !old) return;
      if (!(await this.claim(ws, state))) return;
      if (JSON.stringify(old) !== JSON.stringify(list)) await store.put("fl:" + me, list);
      if (at > was) await store.put("ft:" + me, at);
      return;
    }
    if (message.k === "ps") {
      const sub = { e: String(message.e || ""), p: String(message.p || ""), a: String(message.a || "") };
      if (!validSub(sub, this.env.PUSH_TEST_HOST) || !(await this.claim(ws, state))) {
        this.send(ws, { k: "psr", ok: false });
        return;
      }
      // a browser belongs to one player at a time
      const owner = "pe:" + (await sha(sub.e)), was = await store.get(owner);
      if (was && was !== me) await this.unsub(was, sub.e);
      const list = ((await store.get("ps:" + me)) || []).filter((s) => s.e !== sub.e).slice(-3);
      list.push(sub);
      await store.put({ ["ps:" + me]: list, [owner]: me });
      this.send(ws, { k: "psr", ok: true });
      return;
    }
    if (message.k === "pu") {
      if (typeof message.e === "string") await this.unsub(me, message.e);
      return;
    }
    if (message.k === "inv") {
      const to = message.to, code = String(message.code || "");
      if (typeof to !== "string" || !ID_RE.test(to) || to === me || !/^[A-Z0-9]{4,10}$/.test(code)) return;
      const say = (how) => this.send(ws, { k: "ivs", to, how });
      const theirs = await store.get("fl:" + to);
      if (theirs && !theirs.some((f) => f.c === codeOf(me))) return say("no");
      if (!this.allow("inv:" + me + to, 1, 15000) || !this.allow("inv:" + me, 30, 600e3)) return say("wait");
      const nm = cleanName(state.nm) || "A friend", t = Date.now();
      const list = ((await store.get("iv:" + to)) || []).filter((r) => r.from !== me && t - r.t < INV_TTL).slice(-9);
      list.push({ from: me, nm, code, t });
      await store.put("iv:" + to, list);
      const target = this.peer(to);
      if (target) this.send(target, { k: "inv", from: me, nm, code });
      if (await this.seen(target, to, me)) return say("live");
      say((await this.notify(to, { t: "inv", from: codeOf(me), nm, code })) ? "push" : "saved");
    }
  }
  // commands from an admin. Everything that touches somebody else goes through here, never from player to player
  async admin(ws, state, message) {
    const say = (text) => this.send(ws, { k: "adr", text });
    const store = this.ctx.storage, text = String(message.text || "").slice(0, 160), who = String(message.who || "").trim().slice(0, 20);
    const all = this.ctx.getWebSockets().map((w) => ({ w, st: this.clientState(w) })).filter((x) => x.st.id && x.w.readyState === WebSocket.OPEN);
    const label = (x) => `${cleanName(x.st.nm) || "Player"} (${codeOf(x.st.id)})`;
    if (message.c === "players") return say(`${all.length} online: ` + all.slice(0, 40).map(label).join(", "));
    if (message.c === "say") {
      if (text) for (const x of all) this.send(x.w, { k: "adx", c: "say", text });
      return;
    }
    if (message.c === "bans") {
      const rows = [...(await store.list({ prefix: "ban:", limit: 60 }))];
      return say(rows.length ? "Banned: " + rows.map(([k, v]) => `${v.nm} (${codeOf(k.slice(4))})`).join(", ") : "Nobody is banned");
    }
    if (message.c === "unban") {
      const id = "limelite-yard-" + who.toUpperCase(), row = await store.get("ban:" + id);
      if (!row) return say("That code is not banned");
      await store.delete("ban:" + id);
      if (row.kh) await store.delete("bank:" + row.kh);
      return say(row.nm + " can play again");
    }
    if (!["kick", "ban", "heal", "kill", "bring"].includes(message.c) || !who) return;
    let hit = all.filter((x) => codeOf(x.st.id) === who.toUpperCase());
    if (!hit.length) hit = all.filter((x) => cleanName(x.st.nm).toLowerCase() === who.toLowerCase());
    if (hit.length > 1) return say("More than one player has that name, use the code: " + hit.map(label).join(", "));
    const t = hit[0];
    if (!t) {
      if (message.c !== "ban" || !ID_RE.test("limelite-yard-" + who.toUpperCase())) return say("Nobody online with that name or code");
    }
    const id = t ? t.st.id : "limelite-yard-" + who.toUpperCase();
    if (id !== state.id && ADMINS.includes(codeOf(id)) && (message.c === "kick" || message.c === "ban")) return say("You can't do that to another admin");
    if (id === state.id && (message.c === "kick" || message.c === "ban")) return say("That is you");
    if (message.c === "ban") {
      const kh = (t && t.st.kh) || (await store.get("key:" + id)) || null, nm = t ? cleanName(t.st.nm) || "Player" : "Player";
      await store.put("ban:" + id, { nm, kh, t: Date.now() });
      if (kh) await store.put("bank:" + kh, id);
      if (t) {
        this.send(t.w, { k: "banned" });
        await this.dropLinks(id);
        try { t.w.close(1008, "banned"); } catch {}
      }
      return say(`${nm} (${codeOf(id)}) is banned`);
    }
    const p = message.c === "bring" && Array.isArray(message.p) && message.p.length === 3 && message.p.every((v) => Number.isFinite(v) && Math.abs(v) < 500) ? message.p : undefined;
    if (message.c === "bring" && !p) return;
    this.send(t.w, { k: "adx", c: message.c, p });
    if (message.c === "kick") await this.dropLinks(id);
    say(({ kick: "Kicked ", heal: "Healed ", kill: "Eliminated ", bring: "Brought " })[message.c] + label(t));
  }
  async unsub(id, endpoint) {
    const store = this.ctx.storage, list = (await store.get("ps:" + id)) || [], left = list.filter((s) => s.e !== endpoint);
    if (left.length === list.length) return;
    if (left.length) await store.put("ps:" + id, left);
    else await store.delete("ps:" + id);
    await store.delete("pe:" + (await sha(endpoint)));
  }
  // votes and the weekly table. Results are reported by the players' own games, so treat the table as friendly, not official.
  async community(ws, state, message) {
    const poll = community.poll, store = this.ctx.storage, now = Date.now();
    const week = "lb:" + Math.floor((Math.floor(now / 864e5) + 3) / 7); // weeks start on Monday, UTC
    const mineKey = `pv:${poll.id}:${state.id}`, votesKey = "pc:" + poll.id;
    let votes = (await store.get(votesKey)) || poll.options.map(() => 0);
    let mine = await store.get(mineKey);
    if (typeof mine !== "number") mine = -1;
    if (message.k === "cv" && message.id === poll.id && Number.isInteger(message.o) && message.o >= 0 && message.o < poll.options.length && message.o !== mine) {
      votes = poll.options.map((_, i) => Math.max(0, (votes[i] || 0) + (i === message.o ? 1 : 0) - (i === mine ? 1 : 0)));
      mine = message.o;
      await store.put({ [votesKey]: votes, [mineKey]: mine });
    }
    let table = (await store.get(week)) || {};
    if (message.k === "cs") {
      if (now - (state.cs || 0) < 40000) return;
      // must be connected to another player, so solo games never count
      let linked = [...this.links.values()].some((l) => l.a === state.id || l.b === state.id);
      if (!linked) for (const l of (await store.list({ prefix: "link:" })).values()) if (l.a === state.id || l.b === state.id) linked = true;
      if (!linked) return;
      state.cs = now;
      ws.serializeAttachment(state);
      const code = state.id.replace("limelite-yard-", ""), row = table[code] || { w: 0, e: 0 };
      row.nm = cleanName(state.nm) || "Player";
      row.w += message.w === 1 ? 1 : 0;
      row.e += Math.max(0, Math.min(40, Math.floor(Number(message.e) || 0)));
      table[code] = row;
      const rows = Object.entries(table);
      if (rows.length > 500) table = Object.fromEntries(rows.sort((a, b) => b[1].w - a[1].w || b[1].e - a[1].e).slice(0, 400));
      await store.put(week, table);
    }
    const top = Object.entries(table).sort((a, b) => b[1].w - a[1].w || b[1].e - a[1].e).slice(0, 10).map(([id, r]) => ({ id, nm: r.nm, w: r.w, e: r.e }));
    this.send(ws, { k: "cmd", poll: poll.id, votes, mine, top });
  }
  clientState(ws) {
    return ws.deserializeAttachment() || { id: null, tokens: 200, last: Date.now(), queue: null };
  }
  peer(id) {
    const hit = this.byId.get(id);
    if (hit && hit.readyState === WebSocket.OPEN && this.clientState(hit).id === id) return hit;
    const ws = this.ctx.getWebSockets().find((w) => this.clientState(w).id === id) || null;
    if (ws) this.byId.set(id, ws);
    else this.byId.delete(id);
    return ws;
  }
  send(ws, message) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }
  unqueue(ws, state = this.clientState(ws)) {
    if (!state.queue) return;
    state.queue = null;
    ws.serializeAttachment(state);
  }
  queued(mode) {
    return this.ctx.getWebSockets().map((ws) => ({ ws, state: this.clientState(ws) })).filter((item) => item.ws.readyState === WebSocket.OPEN && item.state.id && item.state.queue?.mode === mode);
  }
  // free for all is drop in: join a running match with room, otherwise start one and leave it open
  freeForAll(ws, state, message) {
    const size = Math.max(1, Math.min(FFA_MAX, Math.round(Number(message.size) || 1)));
    if (message.open) {
      state.queue = { mode: "ffa", size, open: true, t: Date.now() };
      ws.serializeAttachment(state);
      return;
    }
    const host = this.queued("ffa").filter((item) => item.ws !== ws && item.state.queue.open && item.state.queue.size + size <= FFA_MAX).sort((a, b) => b.state.queue.size - a.state.queue.size)[0];
    if (!host) {
      this.send(ws, { k: "m", role: "host", mode: "ffa", need: 1 });
      return;
    }
    host.state.queue.size += size; // the host reports the real number once they are in
    host.ws.serializeAttachment(host.state);
    this.send(ws, { k: "m", role: "join", mode: "ffa", host: host.state.id.replace("limelite-yard-", "") });
  }
  async alarm() {
    while (this.tryRanked(this.queued("1v1r")));
    if (this.queued("1v1r").length) await this.wakeAt(Date.now() + RANK_TICK);
    for (const [key, t] of await this.ctx.storage.list({ prefix: "gone:" })) {
      const id = key.slice(5);
      if (Date.now() < t + AWAY) {
        await this.wakeAt(t + AWAY);
        continue;
      }
      await this.ctx.storage.delete(key);
      if (!this.peer(id)) await this.dropLinks(id);
    }
  }
  tryRanked(queued) {
    const now = Date.now();
    const list = queued.map((item) => ({ item, rt: item.state.queue.rt || 0, w: (now - (item.state.queue.t || now)) / 1000 }));
    let best = null;
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        const d = Math.abs(list[a].rt - list[b].rt);
        const win = 100 + 40 * Math.max(list[a].w, list[b].w);
        if (d <= win && (!best || d < best.d)) best = { a: list[a], b: list[b], d };
      }
    }
    if (!best) return false;
    const host = best.a.w >= best.b.w ? best.a : best.b, guest = host === best.a ? best.b : best.a;
    this.unqueue(host.item.ws, host.item.state);
    this.unqueue(guest.item.ws, guest.item.state);
    this.send(host.item.ws, { k: "m", role: "host", mode: "1v1r", need: 2, opp: guest.rt });
    this.send(guest.item.ws, { k: "m", role: "join", mode: "1v1r", host: host.item.state.id.replace("limelite-yard-", ""), opp: host.rt });
    return true;
  }
  tryMatch(mode, queued) {
    const need = NEED[mode];
    const pick = [];
    let total = 0;
    for (const item of queued) {
      if (total + item.state.queue.size <= need) {
        pick.push(item);
        total += item.state.queue.size;
        if (total === need) break;
      }
    }
    if (total !== need) return;
    for (const item of pick) this.unqueue(item.ws, item.state);
    const host = pick[0];
    this.send(host.ws, { k: "m", role: "host", mode, need });
    for (const item of pick.slice(1)) {
      this.send(item.ws, { k: "m", role: "join", mode, host: host.state.id.replace("limelite-yard-", "") });
    }
  }
  async relayLinked(ws, from, message, cid) {
    let link = this.links.get(cid);
    if (!link) {
      link = await this.ctx.storage.get(`link:${cid}`);
      if (link) this.links.set(cid, link);
    }
    if (!link || (link.a !== from && link.b !== from)) return;
    const other = link.a === from ? link.b : link.a;
    this.send(this.peer(other), { k: message.k, from, cid, d: message.d });
    if (message.k === "x") {
      this.links.delete(cid);
      await this.ctx.storage.delete(`link:${cid}`);
    }
  }
}
