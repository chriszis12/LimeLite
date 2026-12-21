// LimeLite Cloudflare Worker: static assets + WebSocket switchboard (Durable Object).
// Reconstructed from the bundle currently deployed as the "limelite" Worker.
import { DurableObject } from "cloudflare:workers";

const ID_RE = /^limelite-yard-[A-Z0-9]{4,10}$/;
const NEED = { "1v1": 2, "2v2": 4, "1v1r": 2 };
const RANK_TICK = 2500;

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
      return;
    }
    if (!state.id) return;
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
