// LimeLite worker: serves the static game and runs the WebSocket switchboard (lobbies, matchmaking, friends).
import { DurableObject } from "cloudflare:workers";
import community from "../public/community.json";

const ID_RE = /^limelite-yard-[A-Z0-9]{4,10}$/;
const NEED = { "1v1": 2, "2v2": 4, "1v1r": 2 };
const RANK_TICK = 2500;
const FR_TTL = 14 * 24 * 3600 * 1000; // pending friend requests expire after two weeks
const FR_MAX = 25;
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
      return new Response("ok", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (url.pathname === "/ws") {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      const id = env.SWITCHBOARD.idFromName("limelite-switchboard");
      return env.SWITCHBOARD.get(id).fetch(request);
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405 });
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
        } else {
          this.send(ws, { k: "taken" });
          return;
        }
      }
      state.tok = typeof message.tok === "string" ? message.tok.slice(0, 32) : null;
      state.id = message.id;
      ws.serializeAttachment(state);
      this.byId.set(state.id, ws);
      this.send(ws, { k: "ok" });
      await this.deliverFriends(ws, state.id);
      return;
    }
    if (!state.id) return;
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
      let list = ((await this.ctx.storage.get(key)) || []).filter((r) => now - r.t < FR_TTL);
      if (!list.some((r) => r.from === state.id)) {
        if (list.length >= FR_MAX) {
          this.send(ws, { k: "frs", to, ok: false, why: "full" });
          return;
        }
        list.push({ from: state.id, nm: cleanName(state.nm), t: now });
        await this.ctx.storage.put(key, list);
      }
      const target = this.peer(to);
      if (target) this.send(target, { k: "fri", from: state.id, nm: cleanName(state.nm) });
      this.send(ws, { k: "frs", to, ok: true });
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
        const note = { id: state.id, nm: cleanName(state.nm) };
        const target = this.peer(from);
        if (target) this.send(target, { k: "fra", list: [note] });
        else {
          const ak = "fa:" + from;
          const acc = ((await this.ctx.storage.get(ak)) || []).filter((r) => r.id !== state.id).slice(-30);
          acc.push(note);
          await this.ctx.storage.put(ak, acc);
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
      if (!NEED[message.mode]) return;
      const size = message.size === 2 ? 2 : 1;
      if ((message.mode === "1v1" || message.mode === "1v1r") && size > 1) {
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
        if (this.queued("1v1r").length && (await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + RANK_TICK);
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
    const links = await this.ctx.storage.list({ prefix: "link:" });
    const removals = [];
    for (const [key, link] of links) {
      if (link.a !== state.id && link.b !== state.id) continue;
      removals.push(this.ctx.storage.delete(key));
      this.links.delete(key.slice(5));
      const other = link.a === state.id ? link.b : link.a;
      this.send(this.peer(other), { k: "x", from: state.id, cid: key.slice(5) });
    }
    await Promise.all(removals);
    if (code >= 1e3 && code < 5e3 && ![1004, 1005, 1006, 1015].includes(code)) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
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
  async alarm() {
    while (this.tryRanked(this.queued("1v1r")));
    if (this.queued("1v1r").length) await this.ctx.storage.setAlarm(Date.now() + RANK_TICK);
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
