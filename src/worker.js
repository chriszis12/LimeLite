// LimeLite Cloudflare Worker: static assets + WebSocket switchboard (Durable Object).
// Reconstructed from the bundle currently deployed as the "limelite" Worker.
import { DurableObject } from "cloudflare:workers";

const ID_RE = /^limelite-yard-[A-Z0-9]{4,10}$/;
const NEED = { "1v1": 2, "2v2": 4 };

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
    if (message.k === "w") {
      if (!Array.isArray(message.ids)) return;
      const online = new Set(this.ctx.getWebSockets().map((socket) => this.clientState(socket).id));
      const on = message.ids.slice(0, 60).filter((id) => typeof id === "string" && ID_RE.test(id) && online.has(id));
      this.send(ws, { k: "o", on });
      return;
    }
    if (message.k === "reg") {
      if (state.id || typeof message.id !== "string" || !ID_RE.test(message.id)) {
        ws.close(1008, "Invalid player ID");
        return;
      }
      const old = this.peer(message.id);
      if (old) {
        this.send(ws, { k: "taken" });
        return;
      }
      state.id = message.id;
      ws.serializeAttachment(state);
      this.send(ws, { k: "ok" });
      return;
    }
    if (!state.id) return;
    if (message.k === "q") {
      this.unqueue(ws, state);
      if (!NEED[message.mode]) return;
      const size = message.size === 2 ? 2 : 1;
      if (message.mode === "1v1" && size > 1) {
        this.send(ws, { k: "qn", why: "party" });
        return;
      }
      state.queue = { mode: message.mode, size };
      ws.serializeAttachment(state);
      const queued = this.queued(message.mode);
      this.send(ws, { k: "qa", mode: message.mode, n: queued.reduce((sum, item) => sum + item.state.queue.size, 0) });
      this.tryMatch(message.mode, queued);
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
      await this.ctx.storage.put(`link:${cid}`, { a: state.id, b: message.to });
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
    const links = await this.ctx.storage.list({ prefix: "link:" });
    const removals = [];
    for (const [key, link] of links) {
      if (link.a !== state.id && link.b !== state.id) continue;
      removals.push(this.ctx.storage.delete(key));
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
    return this.ctx.getWebSockets().find((ws) => this.clientState(ws).id === id) || null;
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
    const link = await this.ctx.storage.get(`link:${cid}`);
    if (!link || (link.a !== from && link.b !== from)) return;
    const other = link.a === from ? link.b : link.a;
    if (message.k === "x") await this.ctx.storage.delete(`link:${cid}`);
    this.send(this.peer(other), { k: message.k, from, cid, d: message.d });
  }
}
