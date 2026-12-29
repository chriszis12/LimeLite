// What an account carries between games and devices: looks, unlocks, seasons, challenges and stats. The same code runs in the
// browser and in the worker (tools/build.mjs puts it into the page). Everything earned only ever goes up when two copies meet,
// everything chosen (name, outfit, keys) goes to whoever changed it last.
export const PF = (() => {
  const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
  const num = (v, max) => { v = Math.floor(Number(v)); return v > 0 ? Math.min(v, max) : 0; };
  const word = (v, n) => (typeof v === "string" && /^[\w-]+$/.test(v) ? v.slice(0, n) : undefined);
  const LOOK = ["charStyle", "hair", "elimFx"];
  const FEEL = { sensX: 1, sensY: 1, adsMult: 1, editSens: 1, invertY: 0, fov: 1, autoSprint: 0, toggleCrouch: 0, toggleAds: 0, turbo: 0, confirmRelease: 0, editRelease: 0, simpleEdit: 0, wheelReset: 0, wheelSwap: 0,
    padX: 1, padY: 1, padAds: 1, padBuild: 1, padEdit: 1, padDeadL: 1, padDeadR: 1, padAssist: 1, padInvert: 0, padSwap: 0, padRumble: 0, padInstant: 0 };
  // the touch controls: which layout, and the player's own one. [side, x, y, size, opacity, hidden] for each button
  function pad(v) {
    v = obj(v);
    const o = { p: ["classic", "builder", "optimized", "custom"].includes(v.p) ? v.p : "classic" }, l = obj(v.l), n = (x, a, b) => Math.round(Math.min(b, Math.max(a, Number(x) || 0)) * 100) / 100;
    if (v.l && typeof v.l === "object") {
      o.l = { c: {}, b: {} };
      for (const m of ["c", "b"]) for (const [k, e] of Object.entries(obj(l[m])).slice(0, 40)) if (/^[a-z]\w{0,11}$/.test(k) && Array.isArray(e)) o.l[m][k] = [Math.round(n(e[0], 0, 2)), n(e[1], -300, 300), n(e[2], -20, 120), n(e[3], 0.5, 2), n(e[4], 0.2, 1), e[5] ? 1 : 0];
    } else if (o.p === "custom") o.p = "classic";
    return o;
  }
  // the controller: which layout, and the player's own one. An action for each button while fighting (f), building (b) and editing (e)
  function ctl(v) {
    v = obj(v);
    const o = { p: ["builder", "classic", "custom"].includes(v.p) ? v.p : "builder" };
    if (v.m && typeof v.m === "object") {
      o.m = { f: {}, b: {}, e: {} };
      for (const k of ["f", "b", "e"]) for (let i = 0; i < 17; i++) { const a = obj(obj(v.m)[k])[i]; if (typeof a === "string" && /^[a-z]\w{1,15}$/i.test(a)) o.m[k][i] = a; }
    } else if (o.p === "custom") o.p = "builder";
    return o;
  }
  function rank(r) {
    r = obj(r);
    const rp = num(r.rp, 1e5);
    const hist = (Array.isArray(r.hist) ? r.hist : []).slice(-12).map((h) => ({ s: num(obj(h).s, 9999), best: num(obj(h).best, 1e5) })).filter((h) => h.s);
    return { rp, w: num(r.w, 1e6), l: num(r.l, 1e6), s: num(r.s, 9999), best: Math.max(rp, num(r.best, 1e5)), hist };
  }
  function clean(p) {
    p = obj(p);
    const o = { v: 1, t: num(p.t, 9e15), play: num(p.play, 1e9), srew: [...new Set((Array.isArray(p.srew) ? p.srew : []).map((x) => word(x, 24)).filter(Boolean))].slice(0, 200).sort(), rank: rank(p.rank) };
    const d = obj(p.daily), dp = Array.isArray(d.p) ? d.p : [], s = obj(p.stats);
    o.daily = { d: num(d.d, 1e6), p: [0, 1, 2].map((i) => Math.min(1e5, Math.max(0, Number(dp[i]) || 0))), k: d.k ? 1 : 0, n: num(d.n, 1e5) };
    o.stats = { k: num(s.k, 1e8), w: num(s.w, 1e8), m: num(s.m, 1e8) };
    const name = String(p.name || "").replace(/[^\w \-.]/g, "").slice(0, 16);
    if (name) o.name = name;
    o.look = {}; o.feel = {}; o.binds = {};
    for (const k of LOOK) { const w = word(obj(p.look)[k], 24); if (w) o.look[k] = w; }
    for (const k in FEEL) { const v = obj(p.feel)[k]; if (FEEL[k] ? Number.isFinite(v) && Math.abs(v) < 1000 : typeof v === "boolean") o.feel[k] = v; }
    for (const [k, v] of Object.entries(obj(p.binds)).slice(0, 60)) if (word(k, 20) === k && k !== "__proto__" && Array.isArray(v)) o.binds[k] = v.slice(0, 2).map((x) => (typeof x === "string" && /^\w{0,20}$/.test(x) ? x : ""));
    if (p.pad) o.pad = pad(p.pad);
    if (p.ctl) o.ctl = ctl(p.ctl);
    return o;
  }
  // neither copy is trusted to be the newer one
  function merge(a, b) {
    a = clean(a); b = clean(b);
    const late = b.t > a.t ? b : a, games = (r) => r.w + r.l;
    const r = a.rank.s !== b.rank.s ? (a.rank.s > b.rank.s ? a.rank : b.rank) : games(a.rank) !== games(b.rank) ? (games(a.rank) > games(b.rank) ? a.rank : b.rank) : a.rank.rp >= b.rank.rp ? a.rank : b.rank;
    const hist = new Map();
    for (const h of [...a.rank.hist, ...b.rank.hist]) hist.set(h.s, Math.max(h.best, hist.get(h.s) || 0));
    const same = a.daily.d === b.daily.d, day = same ? { d: a.daily.d, p: a.daily.p.map((v, i) => Math.max(v, b.daily.p[i])), k: a.daily.k | b.daily.k } : a.daily.d > b.daily.d ? { ...a.daily } : { ...b.daily };
    return {
      ...late,
      name: late.name || a.name || b.name,
      ...(late.pad || a.pad || b.pad ? { pad: late.pad || a.pad || b.pad } : {}),
      ...(late.ctl || a.ctl || b.ctl ? { ctl: late.ctl || a.ctl || b.ctl } : {}),
      play: Math.max(a.play, b.play),
      srew: [...new Set([...a.srew, ...b.srew])].sort(),
      rank: { ...r, best: a.rank.s === b.rank.s ? Math.max(a.rank.best, b.rank.best) : r.best, hist: [...hist].map(([s, best]) => ({ s, best })).sort((x, y) => x.s - y.s).slice(-12) },
      daily: { ...day, n: Math.max(a.daily.n, b.daily.n) },
      stats: { k: Math.max(a.stats.k, b.stats.k), w: Math.max(a.stats.w, b.stats.w), m: Math.max(a.stats.m, b.stats.m) },
    };
  }
  // the same thing from a browser's saved values (get is given a key and returns its text)
  function read(get) {
    const j = (k, d) => { try { return JSON.parse(get(k)) ?? d; } catch { return d; } };
    const c = obj(j("ll_cfg", {})), set = obj(c.s);
    return clean({ t: get("ll_pft") || (used(get) ? 1 : 0), play: get("ll_play"), srew: j("ll_srew", []), rank: j("ll_rank", {}), daily: j("ll_daily", {}), stats: j("ll_stats", {}), name: get("ll_name"), look: set, feel: set, binds: c.b, pad: { p: set.tPreset, l: set.tLayout }, ctl: { p: set.padPreset, m: set.padMap } });
  }
  // a page that was only opened once has a code and a made up name too, that is not an account yet
  const used = (get) => !!(get("ll_onb") || get("ll_cfg") || get("ll_play") || get("ll_friends"));
  const pack = (p) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(p)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const unpack = (t) => { try { return clean(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))))); } catch { return null; } };
  return { clean, merge, pad, ctl, read, used, pack, unpack, LOOK, FEEL: Object.keys(FEEL) };
})();
// The games that share these accounts. Accounts are only ever handed to an address on this list.
export const SITES = { limelite: "https://limelite.chriszis.workers.dev", royale: "https://limelite-royale.chriszis.workers.dev", plus: "https://limelite-plus.chriszis.workers.dev" };
