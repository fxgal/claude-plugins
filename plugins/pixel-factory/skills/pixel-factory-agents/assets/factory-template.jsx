import React, { useState, useEffect, useRef, useCallback } from "react";

/*
 * Pixel Factory Agents: prebuilt template. DO NOT EDIT.
 * The only supported change is replacing the events payload below
 * (the literal comment marker followed by the empty array) with a JSON array of events.
 * Works as a Claude React artifact (replay mode) and served by scripts/local-bridge.mjs (live mode).
 * Written with React.createElement (no JSX syntax) so it runs untranspiled.
 */
const INITIAL_EVENTS = /*__EVENTS_PAYLOAD__*/ [];

const h = React.createElement;
const MONO = "'JetBrains Mono','SFMono-Regular',Menlo,Consolas,monospace";
const BRIDGE_PROBE_URL = "http://localhost:4321/health";
const TOKEN_KEY = "pixel-factory-token";

// A station's zone is what it is doing; it only picks the machine it draws and its accent colour.
const ZONES = [
  { id: "planning", label: "LEYENDO", activity: "Leyendo y planificando", color: "#4aa3df", dark: "#1d5d8a", tint: "rgba(74,163,223,0.08)" },
  { id: "assembly", label: "EDITANDO", activity: "Editando código", color: "#f29a2e", dark: "#99570f", tint: "rgba(242,154,46,0.07)" },
  { id: "qa", label: "VERIFICANDO", activity: "Tests, lint y reviews", color: "#5cc46a", dark: "#2a7535", tint: "rgba(92,196,106,0.08)" },
];
const ZONE_BY_ID = {};
for (const z of ZONES) ZONE_BY_ID[z.id] = z;
// Stations are laid out by whether they need the user: that is what a busy developer has to see first.
const LANES = [
  { id: "attention", label: "TE TOCA", color: "#facc15", dark: "#a16207", tint: "rgba(250,204,21,0.09)" },
  { id: "working", label: "EN PRODUCCIÓN", color: "#38bdf8", dark: "#0369a1", tint: "rgba(56,189,248,0.07)" },
  { id: "paused", label: "EN PAUSA", color: "#94a3b8", dark: "#475569", tint: "rgba(148,163,184,0.05)" },
];
const LANE_BY_ID = {};
for (const z of LANES) LANE_BY_ID[z.id] = z;
const WAIT_KIND = { permission: "permiso", question: "pregunta", reply: "respuesta lista" };

const STATE_INFO = {
  idle: { label: "EN PAUSA", color: "#9ca3af" },
  thinking: { label: "PENSANDO", color: "#60a5fa" },
  working: { label: "TRABAJANDO", color: "#f59e0b" },
  handoff: { label: "DELEGANDO", color: "#a78bfa" },
  approval_needed: { label: "TE NECESITA", color: "#ef4444" },
  completed: { label: "TERMINADO", color: "#22c55e" },
  awaiting: { label: "RESPUESTA LISTA", color: "#facc15" },
};
const ACTIVE_STATES = new Set(["thinking", "working", "handoff", "approval_needed"]);
const STATE_ALIASES = {
  idle: "idle", waiting: "idle", paused: "idle", offline: "idle",
  thinking: "thinking", planning: "thinking", analyzing: "thinking", analysing: "thinking",
  working: "working", busy: "working", running: "working", executing: "working", in_progress: "working",
  handoff: "handoff", delegating: "handoff", delivering: "handoff",
  approval_needed: "approval_needed", approval: "approval_needed", needs_approval: "approval_needed",
  blocked: "approval_needed", alert: "approval_needed",
  completed: "completed", complete: "completed", done: "completed", success: "completed", finished: "completed",
  awaiting: "awaiting", awaiting_input: "awaiting", waiting_for_user: "awaiting", your_turn: "awaiting", input_needed: "awaiting",
};
const TASK_STATUS = {
  done: { label: "HECHA", color: "#22c55e", mark: "■" },
  doing: { label: "EN CURSO", color: "#f59e0b", mark: "▶" },
  todo: { label: "PENDIENTE", color: "#9ca3af", mark: "□" },
};
const AVATAR_LABEL = { robot: "Robot industrial", scientist: "Científico de planos", worker: "Operario con casco" };
const CODE_TOKENS = ["</>", "{ }", "api/", "=>", "fn()", "UI", "<code>", "0x1F", "ok()", "[ ]"];

// World layout constants, in world pixels.
const L = { WALL: 46, HEAD: 20, SLOT_W: 120, SLOT_H: 100, PAD: 14, GAP: 22, BELT_H: 26, PLATE: 30, BOTTOM: 26, EMPTY_W: 56 };

/* ------------------------------------------------------------------ utils */

function clip(v, n) {
  if (v == null) return "";
  const s = typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "";
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
/** An absolute https URL without credentials, or "" (event data must never become a javascript: or http: link). */
function safeHttpsUrl(v) {
  if (typeof v !== "string" || v.length > 400) return "";
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? u.href : "";
  } catch (err) {
    console.warn("pixel-factory: URL descartada", err);
    return "";
  }
}
function clamp(v, a, b) {
  return v < a ? a : v > b ? b : v;
}
function hashStr(s) {
  let x = 2166136261;
  for (let i = 0; i < s.length; i++) {
    x ^= s.charCodeAt(i);
    x = Math.imul(x, 16777619);
  }
  return x >>> 0;
}
function mulberry32(seed) {
  let a = seed;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function normalizeState(s) {
  const k = String(s == null ? "" : s).toLowerCase().trim().replace(/[\s-]+/g, "_");
  return STATE_ALIASES[k] || null;
}
function normalizeTaskStatus(s) {
  const k = String(s == null ? "" : s).toLowerCase().trim();
  if (/^(done|completed|complete|ensamblado|hecho|ok)$/.test(k)) return "done";
  if (/^(doing|in_progress|in progress|en proceso|active|running|working)$/.test(k)) return "doing";
  return "todo";
}
function zoneFromText(s) {
  if (!s) return null;
  if (/(plan|scout|lab|research|arquitect|architect|investig|explor|design|diseñ)/.test(s)) return "planning";
  if (/(review|judge|juez|qa|quality|calidad|test|verif|audit|valid|inspec)/.test(s)) return "qa";
  if (/(build|work|assembl|ensambl|exec|implement|code|dev|maquin|constru)/.test(s)) return "assembly";
  return null;
}
function normalizeZone(zone, fallbackText) {
  const z = String(zone == null ? "" : zone).toLowerCase().trim();
  if (ZONE_BY_ID[z]) return z;
  return zoneFromText(z) || zoneFromText(String(fallbackText == null ? "" : fallbackText).toLowerCase()) || "assembly";
}
function agentKind(a) {
  const av = String(a.avatar || "").toLowerCase();
  if (av === "robot") return "robot";
  if (av === "scientist") return "scientist";
  if (av === "worker") return "worker";
  if (av === "human") return a.zone === "planning" ? "scientist" : "worker";
  if (/^sub-|robot|\bbot\b|subagent|subagente/i.test(a.id + " " + a.role)) return "robot";
  return a.zone === "planning" ? "scientist" : "worker";
}
function eyeColor(state) {
  return (
    { working: "#22d3ee", thinking: "#60a5fa", approval_needed: "#ef4444", completed: "#4ade80", handoff: "#a78bfa", awaiting: "#facc15" }[
      state
    ] || "#64748b"
  );
}
function fileLabel(text) {
  const m = /([\w@.-]+\.[A-Za-z0-9]{1,6})(?![\w.])/.exec(String(text || ""));
  return m ? m[1] : "";
}

/* ---------------------------------------------------------------- sprites */

const SPRITE_CACHE = new Map();
const SKINS = ["#f1c7a0", "#d9a173", "#a86b42", "#6e4426"];
const SKIN_SHADE = ["#d9a57e", "#b98256", "#8a5531", "#53321b"];
const VESTS = ["#ff8a1f", "#d4e157"];
const HAIRS = ["#2b1d14", "#e5e7eb", "#6b4423"];

function outlineSprite(src) {
  const c = document.createElement("canvas");
  c.width = src.width;
  c.height = src.height;
  const g = c.getContext("2d");
  const sil = document.createElement("canvas");
  sil.width = src.width;
  sil.height = src.height;
  const sg = sil.getContext("2d");
  sg.drawImage(src, 0, 0);
  sg.globalCompositeOperation = "source-in";
  sg.fillStyle = "#0b0d10";
  sg.fillRect(0, 0, sil.width, sil.height);
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) g.drawImage(sil, dx, dy);
  g.drawImage(src, 0, 0);
  return c;
}

function paintHuman(g, kind, zone, variant, pose, frame) {
  const R = (x, y, w, hh, c) => {
    g.fillStyle = c;
    g.fillRect(2 + x, 2 + y, w, hh);
  };
  const sci = kind === "scientist";
  const si = variant % SKINS.length;
  const skin = SKINS[si];
  const skinShade = SKIN_SHADE[si];
  const vest = VESTS[(variant >>> 3) % VESTS.length];
  const hair = HAIRS[(variant >>> 5) % HAIRS.length];
  const top = sci ? "#eef1f5" : vest;
  const topShade = sci ? "#b8c0cc" : "#c2560f";
  const sleeve = sci ? "#eef1f5" : "#34466b";
  const pants = sci ? "#3b4252" : "#2e3a59";
  R(4, 17, 3, 5, pants);
  R(9, 17, 3, 5, pants);
  R(3, 22, 4, 2, "#1f2328");
  R(9, 22, 4, 2, "#1f2328");
  if (sci) {
    R(3, 10, 10, 10, top);
    R(12, 10, 1, 10, topShade);
    R(7, 10, 2, 6, "#5b8bd6");
    R(7, 11, 2, 1, "#1e3a8a");
    R(4, 15, 2, 2, topShade);
    R(8, 16, 1, 4, topShade);
  } else {
    R(3, 10, 10, 8, top);
    R(12, 10, 1, 8, topShade);
    R(7, 10, 2, 3, "#34466b");
    R(3, 15, 10, 1, "#f1f5f9");
    R(5, 10, 1, 5, "#f1f5f9");
    R(10, 10, 1, 5, "#f1f5f9");
  }
  if (pose === "up") {
    R(1, 5, 2, 6, sleeve);
    R(13, 5, 2, 6, sleeve);
    R(1, 3, 2, 2, skin);
    R(13, 3, 2, 2, skin);
  } else if (pose === "hold") {
    R(2, 3, 2, 8, sleeve);
    R(12, 3, 2, 8, sleeve);
    R(2, 1, 2, 2, skin);
    R(12, 1, 2, 2, skin);
  } else if (pose === "work") {
    const d = frame ? 1 : 0;
    R(1, 11, 2, 4, sleeve);
    R(13, 11, 2, 4, sleeve);
    R(2, 14 - d, 4, 2, sleeve);
    R(10, 13 + d, 4, 2, sleeve);
    R(5, 14 - d, 2, 2, skin);
    R(9, 13 + d, 2, 2, skin);
  } else if (pose === "think") {
    R(1, 11, 2, 6, sleeve);
    R(1, 17, 2, 2, skin);
    R(13, 11, 2, 3, sleeve);
    R(11, 10, 3, 2, sleeve);
    R(10, 8, 2, 2, skin);
  } else {
    R(1, 11, 2, 6, sleeve);
    R(13, 11, 2, 6, sleeve);
    R(1, 17, 2, 2, skin);
    R(13, 17, 2, 2, skin);
  }
  R(6, 9, 4, 1, skinShade);
  R(4, 3, 8, 6, skin);
  R(11, 3, 1, 6, skinShade);
  R(6, 6, 1, 1, "#1f2937");
  R(9, 6, 1, 1, "#1f2937");
  R(7, 8, 2, 1, skinShade);
  if (pose === "think") R(10, 8, 2, 2, skin);
  if (sci) {
    if (hair === "#e5e7eb") {
      R(3, 3, 1, 4, hair);
      R(12, 3, 1, 4, hair);
      R(4, 2, 8, 1, skinShade);
    } else {
      R(4, 1, 8, 2, hair);
      R(3, 2, 1, 4, hair);
      R(12, 2, 1, 4, hair);
    }
    R(5, 5, 3, 1, "#94a3b8");
    R(8, 5, 3, 1, "#94a3b8");
    R(5, 6, 1, 1, "#cbd5e1");
    R(10, 6, 1, 1, "#cbd5e1");
  } else {
    R(4, 0, 8, 1, zone.color);
    R(3, 1, 10, 2, zone.color);
    R(5, 1, 2, 1, "#ffffff");
    R(7, 0, 2, 3, zone.dark);
    R(2, 3, 12, 1, zone.dark);
  }
}

function paintRobot(g, zone, pose, frame, eye) {
  const R = (x, y, w, hh, c) => {
    g.fillStyle = c;
    g.fillRect(2 + x, 2 + y, w, hh);
  };
  const M = "#a3adba";
  const Md = "#6b7686";
  const Ml = "#d6dde4";
  const V = "#0f172a";
  R(7, 0, 2, 1, zone.color);
  R(7, 1, 2, 2, Md);
  R(3, 3, 10, 7, M);
  R(3, 3, 10, 1, Ml);
  R(3, 9, 10, 1, Md);
  R(4, 4, 8, 4, V);
  R(5, 5, 2, 2, eye);
  R(9, 5, 2, 2, eye);
  R(2, 5, 1, 3, Md);
  R(13, 5, 1, 3, Md);
  R(6, 10, 4, 1, Md);
  R(2, 11, 12, 7, M);
  R(2, 11, 12, 1, Ml);
  R(13, 11, 1, 7, Md);
  R(5, 12, 6, 4, V);
  R(6, 13, 1, 1, eye);
  R(8, 14, 2, 1, eye);
  R(2, 17, 12, 1, zone.color);
  if (pose === "up" || pose === "hold") {
    R(0, 4, 2, 7, Md);
    R(14, 4, 2, 7, Md);
    R(0, 2, 2, 2, Ml);
    R(14, 2, 2, 2, Ml);
  } else if (pose === "work") {
    const d = frame ? 1 : 0;
    R(0, 11, 2, 4, Md);
    R(14, 11, 2, 4, Md);
    R(1, 14 - d, 4, 2, Md);
    R(11, 13 + d, 4, 2, Md);
    R(4, 15 - d, 2, 2, Ml);
    R(10, 14 + d, 2, 2, Ml);
  } else {
    R(0, 11, 2, 6, Md);
    R(14, 11, 2, 6, Md);
    R(0, 17, 2, 2, Ml);
    R(14, 17, 2, 2, Ml);
  }
  R(4, 18, 3, 4, Md);
  R(9, 18, 3, 4, Md);
  R(3, 22, 4, 2, "#374151");
  R(9, 22, 4, 2, "#374151");
}

function charSprite(kind, zone, variant, pose, frame, eye) {
  const key = [kind, zone.id, variant % 64, pose, frame, kind === "robot" ? eye : ""].join("|");
  const cached = SPRITE_CACHE.get(key);
  if (cached) return cached;
  const raw = document.createElement("canvas");
  raw.width = 20;
  raw.height = 28;
  const g = raw.getContext("2d");
  if (kind === "robot") paintRobot(g, zone, pose, frame, eye);
  else paintHuman(g, kind, zone, variant, pose, frame);
  const out = outlineSprite(raw);
  SPRITE_CACHE.set(key, out);
  return out;
}

function poseFor(a, now) {
  const since = now - a.stateSince;
  if (a.state === "working") return ["work", Math.floor(now * 6) % 2];
  if (a.state === "thinking") return ["think", 0];
  if (a.state === "handoff" && since < 1.1) return ["hold", 0];
  if (a.state === "completed" && since < 1.6) return [Math.floor(now * 4) % 2 ? "up" : "down", 0];
  return ["down", 0];
}

function pxLine(g, x0, y0, x1, y1, w, color) {
  g.fillStyle = color;
  let ax = Math.round(x0);
  let ay = Math.round(y0);
  const bx = Math.round(x1);
  const by = Math.round(y1);
  const dx = Math.abs(bx - ax);
  const dy = -Math.abs(by - ay);
  const sx = ax < bx ? 1 : -1;
  const sy = ay < by ? 1 : -1;
  let err = dx + dy;
  const off = w >> 1;
  for (let guard = 0; guard < 512; guard++) {
    g.fillRect(ax - off, ay - off, w, w);
    if (ax === bx && ay === by) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      ax += sx;
    }
    if (e2 <= dx) {
      err += dx;
      ay += sy;
    }
  }
}

function drawCheckBadge(g, x, y) {
  g.fillStyle = "#0b0d10";
  g.fillRect(x + 1, y - 1, 9, 13);
  g.fillRect(x - 1, y + 1, 13, 9);
  g.fillRect(x, y, 11, 11);
  g.fillStyle = "#16a34a";
  g.fillRect(x + 2, y, 7, 11);
  g.fillRect(x, y + 2, 11, 7);
  g.fillRect(x + 1, y + 1, 9, 9);
  g.fillStyle = "#4ade80";
  g.fillRect(x + 2, y + 1, 3, 1);
  g.fillStyle = "#f0fdf4";
  for (const [px, py] of [[2, 5], [3, 6], [4, 7], [5, 6], [6, 5], [7, 4], [8, 3]]) g.fillRect(x + px, y + py, 1, 2);
}

/** 5x7 pixel question mark, shared by the screen, the bubble and the badge. */
const QUESTION_GLYPH = [[1, 0], [2, 0], [3, 0], [0, 1], [4, 1], [4, 2], [3, 3], [2, 4], [2, 6]];

function drawQuestionBadge(g, x, y) {
  g.fillStyle = "#0b0d10";
  g.fillRect(x + 1, y - 1, 9, 13);
  g.fillRect(x - 1, y + 1, 13, 9);
  g.fillRect(x, y, 11, 11);
  g.fillStyle = "#ca8a04";
  g.fillRect(x + 2, y, 7, 11);
  g.fillRect(x, y + 2, 11, 7);
  g.fillRect(x + 1, y + 1, 9, 9);
  g.fillStyle = "#facc15";
  g.fillRect(x + 2, y + 1, 3, 1);
  g.fillStyle = "#fffbeb";
  for (const [px, py] of QUESTION_GLYPH) g.fillRect(x + 3 + px, y + 2 + py, 1, 1);
}

/* ----------------------------------------------------------------- events */

function newAgent(id, order) {
  return {
    id, order, name: id, role: "", zone: "assembly", zoneRaw: "", explicitZone: false, avatar: null,
    state: "idle", currentTask: "", tool: "", toolDetail: "", message: "", xp: 0, tasks: null, history: [],
    ticket: "", ticketUrl: "", prs: [], approval: null, stateSince: -99, lastEventAt: 0, completedAt: -99, receivedAt: -99,
    waitingSince: 0, waitKind: "", toolSince: 0,
    events: 0, variant: hashStr(id), vx: null,
  };
}

function prepareReplay(raw) {
  const list = Array.isArray(raw) ? raw.filter((e) => e && typeof e === "object" && e.agentId != null) : [];
  const withT = list.map((e, i) => {
    let t = e.t;
    if (typeof t === "string") {
      const parsed = Date.parse(t);
      t = Number.isFinite(parsed) ? parsed / 1000 : Number(t);
    }
    if (typeof t === "number" && t > 1e11) t = t / 1000;
    if (typeof t !== "number" || !Number.isFinite(t)) t = null;
    return { e, i, t };
  });
  let last = 0;
  for (const x of withT) {
    if (x.t == null) x.t = last + 1;
    last = x.t;
  }
  withT.sort((a, b) => a.t - b.t || a.i - b.i);
  const t0 = withT.length ? withT[0].t : 0;
  return withT.map((x) => Object.assign({}, x.e, { __t: x.t - t0 }));
}

/** Which lane a station sits in: it needs the user, it is working on its own, or it is paused. */
function laneOf(a) {
  if (a.state === "approval_needed" || a.state === "awaiting") return "attention";
  if (a.state === "thinking" || a.state === "working" || a.state === "handoff") return "working";
  if (a.state === "idle" && a.background && a.background.length) return "working";
  return "paused";
}
/** Permissions and questions block a session mid-turn; a finished reply can wait a little longer. */
function waitRank(a) {
  return a.state === "approval_needed" || a.waitKind === "permission" || a.waitKind === "question" ? 0 : 1;
}
/**
 * The order everything shows sessions in (plant, table, list, keyboard): TE TOCA first, the most urgent and then the
 * longest waiting on top; the other lanes keep their arrival order.
 */
function queueOrder(agents) {
  const li = (a) => LANES.findIndex((z) => z.id === laneOf(a));
  return agents.slice().sort((a, b) => {
    const d = li(a) - li(b);
    if (d) return d;
    if (laneOf(a) === "attention") {
      const r = waitRank(a) - waitRank(b);
      if (r) return r;
      const wa = a.waitingSince || Infinity;
      const wb = b.waitingSince || Infinity;
      if (wa !== wb) return wa - wb;
    }
    return a.order - b.order;
  });
}
/** "45 s", "12 min", "2 h 05". */
function humanDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + " s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + " min";
  return Math.floor(m / 60) + " h " + String(m % 60).padStart(2, "0");
}
/** "3:40" for a running tool. */
function clockDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
/** "pregunta · 12 min" for a station in TE TOCA; "" when it does not wait or the wait has no start. */
function waitLine(a, nowMs) {
  if (laneOf(a) !== "attention") return "";
  const kind = a.state === "approval_needed" && !a.waitKind ? "permission" : a.waitKind || "reply";
  const label = WAIT_KIND[kind] || "respuesta lista";
  return a.waitingSince ? label + " · " + humanDur(nowMs - a.waitingSince) : label;
}
const PR_STATE = { open: "", draft: "borrador", merged: "mergeada", closed: "cerrada" };
const PR_CI = { pass: "CI ✓", fail: "CI ✗", pending: "CI …", none: "" };
const PR_REVIEW = { approved: "aprobada", changes: "cambios pedidos", required: "review pendiente", "": "" };
/** "PR #123 · CI ✓ · aprobada" and the colour that tells what needs doing. */
function prSummary(p) {
  const parts = ["PR #" + p.number];
  if (PR_STATE[p.state]) parts.push(PR_STATE[p.state]);
  if (p.state !== "merged" && p.state !== "closed") {
    if (PR_CI[p.ci]) parts.push(PR_CI[p.ci]);
    if (PR_REVIEW[p.review]) parts.push(PR_REVIEW[p.review]);
  }
  const color =
    p.state === "merged" ? "#a78bfa"
      : p.state === "closed" ? "#94a3b8"
        : p.ci === "fail" ? "#f87171"
          : p.review === "changes" ? "#fb923c"
            : p.ci === "pending" ? "#facc15"
              : "#4ade80";
  return { text: parts.join(" · "), color };
}

/** Second line of a station plate: the concrete action (tool and its target) beats the generic task phrase. */
function plateLine(a, nowMs) {
  const now = nowMs || Date.now();
  if (laneOf(a) === "attention" && a.state === "awaiting") return waitLine(a, now);
  const detail = String(a.toolDetail || "").trim();
  if ((a.state === "working" || a.state === "approval_needed") && detail) {
    const target = /^[~.\w-]*\/\S+$/.test(detail) ? detail.split("/").pop() : detail;
    const line = a.tool ? a.tool + ": " + target : target;
    // A tool that has been running a while (tests, a build) shows its clock.
    return a.state === "working" && a.toolSince && now - a.toolSince > 15000 ? line + " · " + clockDur(now - a.toolSince) : line;
  }
  const bg = a.background ? a.background.length : 0;
  if (bg && (a.state === "idle" || a.state === "completed" || a.state === "awaiting")) return (a.currentTask || "En espera") + " · " + bg + " en segundo plano";
  return a.currentTask || STATE_INFO[a.state].label.toLowerCase();
}

function sanitizeQuestions(qs) {
  if (!Array.isArray(qs)) return [];
  return qs
    .slice(0, 4)
    .map((q) =>
      q && typeof q === "object" && clip(q.question, 600)
        ? {
            question: clip(q.question, 600),
            header: clip(q.header, 30),
            multiSelect: q.multiSelect === true,
            options: (Array.isArray(q.options) ? q.options : [])
              .slice(0, 8)
              .map((op) => (op && typeof op === "object" ? { label: clip(op.label, 200), description: clip(op.description, 300) } : null))
              .filter((op) => op && op.label),
          }
        : null,
    )
    .filter(Boolean);
}

/** Answers keyed by question text, or null while any question is unanswered. */
function buildAnswers(ap, draft) {
  const out = {};
  for (let i = 0; i < ap.questions.length; i++) {
    const q = ap.questions[i];
    const vals = (draft.picks[i] || []).slice();
    const other = String(draft.other[i] || "").trim();
    if (other) vals.push(other.slice(0, 1000));
    if (!vals.length) return null;
    out[q.question] = q.multiSelect ? vals : vals[0];
  }
  return out;
}

function sanitizeApproval(ap) {
  if (!ap || typeof ap !== "object") return null;
  const requestId = clip(ap.requestId, 80);
  if (!requestId) return null;
  const questions = sanitizeQuestions(ap.questions);
  const isText = ap.kind === "text_question" && typeof ap.text === "string" && ap.text.trim();
  return {
    requestId,
    kind: isText ? "text_question" : ap.kind === "question" && questions.length ? "question" : "permission",
    questions,
    text: isText ? ap.text.slice(0, 4000) : "",
    options: isText && Array.isArray(ap.options) ? ap.options.filter((o) => typeof o === "string" && o.trim()).slice(0, 9).map((o) => clip(o, 80)) : [],
    tool: clip(ap.tool, 80),
    input: typeof ap.input === "string" ? ap.input.slice(0, 20000) : "",
    truncated: Boolean(ap.truncated),
    inputHash: clip(ap.inputHash, 128),
    expiresAt: typeof ap.expiresAt === "number" ? ap.expiresAt : 0,
    expired: Boolean(ap.expired),
  };
}

function applyEvent(world, raw, now, animate) {
  const id = clip(raw.agentId, 80);
  if (!id) return null;
  if (raw.removed) {
    const gone = world.agents.get(id);
    if (!gone) return null;
    world.agents.delete(id);
    world.layoutDirty = true;
    return pushLog(world, { at: now, id, name: gone.name, state: "idle", text: "Sesión cerrada", xp: 0 });
  }
  let a = world.agents.get(id);
  if (!a) {
    a = newAgent(id, world.order++);
    world.agents.set(id, a);
    world.layoutDirty = true;
  }
  const prevLane = laneOf(a);
  const prevRank = prevLane + ":" + waitRank(a) + ":" + a.waitingSince;
  const prevState = a.state;
  const prevXp = a.xp;
  if (raw.name != null && clip(raw.name, 48)) a.name = clip(raw.name, 48);
  if (raw.role != null) a.role = clip(raw.role, 60);
  if (typeof raw.avatar === "string" && /^(robot|human|scientist|worker)$/.test(raw.avatar)) a.avatar = raw.avatar;
  if (raw.zone != null && String(raw.zone).trim()) {
    a.zoneRaw = String(raw.zone).slice(0, 40);
    a.explicitZone = true;
  }
  // The zone only picks the machine a station draws (drawMachine reads it every frame): no relayout needed.
  a.zone = normalizeZone(a.explicitZone ? a.zoneRaw : "", a.role || a.name);
  if ("currentTask" in raw) a.currentTask = clip(raw.currentTask, 160);
  if ("tool" in raw) a.tool = clip(raw.tool, 60);
  if ("toolDetail" in raw) a.toolDetail = clip(raw.toolDetail, 400);
  if ("message" in raw) a.message = clip(raw.message, 400);
  if (typeof raw.xp === "number" && Number.isFinite(raw.xp)) a.xp = Math.max(0, Math.round(raw.xp));
  else if (typeof raw.xpDelta === "number" && Number.isFinite(raw.xpDelta)) a.xp = Math.max(0, a.xp + Math.round(raw.xpDelta));
  if (Array.isArray(raw.background)) {
    a.background = raw.background
      .slice(0, 10)
      .filter((b) => b && typeof b === "object")
      .map((b) => ({ label: clip(b.label, 60) || "proceso", kind: clip(b.kind, 20), since: typeof b.since === "number" ? b.since : 0 }));
  }
  if ("ticket" in raw) {
    const t = clip(raw.ticket, 20);
    a.ticket = /^[A-Za-z]{1,5}-\d{1,6}$/.test(t) ? t.toUpperCase() : "";
  }
  if ("ticketUrl" in raw) a.ticketUrl = safeHttpsUrl(raw.ticketUrl);
  if (Array.isArray(raw.prs)) {
    a.prs = raw.prs
      .slice(-5)
      .filter((p) => p && typeof p === "object" && Number.isInteger(p.number))
      .map((p) => ({
        number: p.number, url: /\/pull\/\d+$/.test(String(p.url || "")) ? safeHttpsUrl(p.url) : "", repo: clip(p.repo, 80),
        state: p.state in PR_STATE ? p.state : "", ci: p.ci in PR_CI ? p.ci : "", review: p.review in PR_REVIEW ? p.review : "",
      }));
  }
  // Epoch ms from the bridge; anything else (or a date in the future) is ignored.
  const epoch = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v < Date.now() + 60000 ? v : 0);
  if ("waitingSince" in raw) a.waitingSince = epoch(raw.waitingSince);
  if ("toolSince" in raw) a.toolSince = epoch(raw.toolSince);
  if ("waitKind" in raw) a.waitKind = raw.waitKind in WAIT_KIND ? raw.waitKind : "";
  if (Array.isArray(raw.tasks)) {
    a.tasks = raw.tasks
      .slice(0, 30)
      .map((t) =>
        typeof t === "string"
          ? { label: clip(t, 120), status: "todo" }
          : t && typeof t === "object"
            ? { label: clip(t.label != null ? t.label : t.content != null ? t.content : t.subject, 120), status: normalizeTaskStatus(t.status) }
            : null,
      )
      .filter((t) => t && t.label);
  }
  const st = normalizeState(raw.state);
  if (st) a.state = st;
  else if (raw.state == null && "tool" in raw && a.tool) a.state = "working";
  if (a.state !== prevState) a.stateSince = now;
  if (a.currentTask && a.history[a.history.length - 1] !== a.currentTask) {
    a.history.push(a.currentTask);
    if (a.history.length > 12) a.history.shift();
  }
  if ("approval" in raw) a.approval = sanitizeApproval(raw.approval);
  if (a.state !== "approval_needed") a.approval = null;
  const lane = laneOf(a);
  if (lane !== prevLane || (lane === "attention" && lane + ":" + waitRank(a) + ":" + a.waitingSince !== prevRank)) world.layoutDirty = true;
  if (animate && lane === "attention" && prevLane !== "attention") world.attention.push(id);
  a.lastEventAt = now;
  a.events += 1;

  let text = a.message || a.currentTask || STATE_INFO[a.state].label;
  const to = clip(raw.toAgentId, 80);
  if (a.state === "handoff" && to && to !== id) {
    let b = world.agents.get(to);
    if (!b) {
      b = newAgent(to, world.order++);
      if (raw.toName) b.name = clip(raw.toName, 48);
      b.zone = normalizeZone("", to);
      world.agents.set(to, b);
      world.layoutDirty = true;
    }
    const label = clip(raw.packageLabel, 28) || fileLabel(a.toolDetail) || clip(a.currentTask, 22) || "entrega";
    text = "Paquete «" + label + "» → " + b.name;
    if (animate) addPackage(world, { from: id, to, color: ZONE_BY_ID[a.zone].color, zone: a.zone, label, d: 0, born: now });
  } else if (raw.packageRoute === "in" || raw.packageRoute === "out") {
    // A package that enters from the left end of the belt (an order for this station) or leaves
    // through the right end (work shipped: a commit, a PR, a finished task). The state does not change.
    const inbound = raw.packageRoute === "in";
    const label = clip(raw.packageLabel, 28) || (inbound ? "orden" : "entrega");
    if (!raw.message) text = inbound ? "Orden «" + label + "» → " + a.name : "«" + label + "» → expedición";
    if (animate) {
      addPackage(world, {
        from: inbound ? ROUTE_IN : id, to: inbound ? id : ROUTE_OUT, kind: inbound ? "order" : "box",
        color: ZONE_BY_ID[a.zone].color, zone: a.zone, label, d: 0, born: now,
      });
    }
  }
  let gainLogged = a.xp > prevXp ? a.xp - prevXp : 0;
  if (animate && a.state === "completed" && prevState !== "completed") {
    a.completedAt = now;
    if (gainLogged <= 0) {
      gainLogged = 10;
      a.xp += 10;
    }
    a.xpGain = gainLogged;
    world.pendingXp.push({ id, gain: gainLogged });
  } else if (!animate && a.state === "completed") {
    a.completedAt = now - 10;
  }
  if (!animate) a.stateSince = now - 10;
  return pushLog(world, { at: now, id, name: a.name, state: a.state, text: clip(text, 160), xp: gainLogged });
}

function pushLog(world, entry) {
  world.seq += 1;
  entry.seq = world.seq;
  world.log.push(entry);
  if (world.log.length > 80) world.log.shift();
  return entry;
}

/* ----------------------------------------------------------------- layout */

function computeLayout(agents) {
  const byZone = { attention: [], working: [], paused: [] };
  queueOrder(Array.from(agents.values())).forEach((a) => byZone[laneOf(a)].push(a));
  const row0Y = L.WALL + L.HEAD;
  const beltY = row0Y + L.SLOT_H + L.PLATE;
  const row1Y = beltY + L.BELT_H + L.PLATE;
  const H = row1Y + L.SLOT_H + L.BOTTOM;
  const zones = [];
  const stations = new Map();
  let x = L.GAP;
  for (const z of LANES) {
    const list = byZone[z.id];
    const cols = Math.max(1, Math.ceil(list.length / 2));
    // An empty zone keeps its place on the belt but shrinks to a narrow strip with a vertical label.
    const w = list.length ? L.PAD * 2 + cols * L.SLOT_W : L.EMPTY_W;
    zones.push({ id: z.id, label: z.label, color: z.color, dark: z.dark, tint: z.tint, x, w, count: list.length });
    list.forEach((a, i) => {
      const col = Math.floor(i / 2);
      const row = i % 2;
      const sx = x + L.PAD + col * L.SLOT_W;
      stations.set(a.id, makeStation(a.id, z.id, sx, row === 0 ? row0Y : row1Y, row, beltY));
    });
    x += w + L.GAP;
  }
  return { W: x, H, beltY, row0Y, row1Y, zones, stations };
}

function makeStation(id, zone, x, y, row, beltY) {
  const spurX = x + 106;
  const dock = { x: spurX, y: y + 74 };
  return {
    id, zone, row, x, y, spurX, dock,
    machine: { x: x + 6, y: y + 4, w: 80, h: 50 },
    feet: { x: x + 44, y: y + 94 },
    spurTop: row === 0 ? dock.y - 6 : beltY + L.BELT_H,
    spurBottom: row === 0 ? beltY : dock.y + 7,
    plate: { x: x + 50, y: row === 0 ? y + L.SLOT_H + L.PLATE / 2 : y - L.PLATE / 2 },
  };
}

const ROUTE_IN = "@entrada";
const ROUTE_OUT = "@expedicion";
const MAX_PACKAGES = 40;
function addPackage(world, p) {
  world.packages.push(p);
  if (world.packages.length > MAX_PACKAGES) world.packages.shift();
}
function packagePath(layout, from, to) {
  const laneIn = layout.beltY + 8;
  if (from === ROUTE_IN) {
    const B = layout.stations.get(to);
    return B ? [{ x: 0, y: laneIn }, { x: B.spurX, y: laneIn }, B.dock] : null;
  }
  if (to === ROUTE_OUT) {
    const A = layout.stations.get(from);
    return A ? [A.dock, { x: A.spurX, y: laneIn }, { x: layout.W, y: laneIn }] : null;
  }
  const A = layout.stations.get(from);
  const B = layout.stations.get(to);
  if (!A || !B) return null;
  const dir = B.spurX >= A.spurX ? 1 : -1;
  const laneY = layout.beltY + (dir > 0 ? 8 : 18);
  return [A.dock, { x: A.spurX, y: laneY }, { x: B.spurX, y: laneY }, B.dock];
}
function pathLength(path) {
  let len = 0;
  for (let i = 1; i < path.length; i++) len += Math.abs(path[i].x - path[i - 1].x) + Math.abs(path[i].y - path[i - 1].y);
  return len;
}
function pointAt(path, d) {
  let rest = d;
  for (let i = 1; i < path.length; i++) {
    const p = path[i - 1];
    const q = path[i];
    const seg = Math.abs(q.x - p.x) + Math.abs(q.y - p.y);
    if (rest <= seg || i === path.length - 1) {
      const k = seg === 0 ? 1 : clamp(rest / seg, 0, 1);
      return { x: p.x + (q.x - p.x) * k, y: p.y + (q.y - p.y) * k };
    }
    rest -= seg;
  }
  return path[path.length - 1];
}

/* ----------------------------------------------------------------- floor */

function drawPipeH(g, x, y, w, hh) {
  g.fillStyle = "#5f7a6e";
  g.fillRect(x, y, w, hh);
  g.fillStyle = "#86a396";
  g.fillRect(x, y + 1, w, 1);
  g.fillStyle = "#3f5a4e";
  g.fillRect(x, y + hh - 1, w, 1);
  for (let jx = x + 40; jx < x + w; jx += 90) {
    g.fillStyle = "#4b6358";
    g.fillRect(jx, y - 1, 4, hh + 2);
    g.fillStyle = "#a7bfb4";
    g.fillRect(jx + 1, y, 1, 1);
    g.fillRect(jx + 1, y + hh - 1, 1, 1);
  }
}
function drawPipeV(g, x, y, w, hh) {
  g.fillStyle = "#5f7a6e";
  g.fillRect(x, y, w, hh);
  g.fillStyle = "#86a396";
  g.fillRect(x + 1, y, 1, hh);
  g.fillStyle = "#3f5a4e";
  g.fillRect(x + w - 1, y, 1, hh);
}
function drawCrate(g, x, y) {
  g.fillStyle = "#7a4e26";
  g.fillRect(x, y, 16, 14);
  g.fillStyle = "#a06a38";
  g.fillRect(x + 1, y + 1, 14, 12);
  g.fillStyle = "#7a4e26";
  g.fillRect(x + 1, y + 6, 14, 1);
  pxLine(g, x + 2, y + 2, x + 13, y + 11, 1, "#7a4e26");
}

function renderFloor(layout) {
  const { W, H, beltY } = layout;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d");
  g.fillStyle = "#83847f";
  g.fillRect(0, 0, W, H);
  const rnd = mulberry32(1337);
  const speck = ["#7a7b76", "#8e8f8a", "#979893", "#72736e"];
  const count = Math.floor((W * H) / 10);
  for (let i = 0; i < count; i++) {
    g.fillStyle = speck[(rnd() * speck.length) | 0];
    g.fillRect((rnd() * W) | 0, (rnd() * H) | 0, 1, 1);
  }
  g.fillStyle = "rgba(0,0,0,0.09)";
  for (let x = 0; x < W; x += 48) g.fillRect(x, L.WALL, 1, H);
  for (let y = L.WALL; y < H; y += 48) g.fillRect(0, y, W, 1);
  for (let i = 0; i < W / 60; i++) {
    let cx = (rnd() * W) | 0;
    let cy = L.WALL + ((rnd() * (H - L.WALL)) | 0);
    for (let k = 0; k < 8; k++) {
      const nx = cx + ((rnd() * 7) | 0) - 2;
      const ny = cy + ((rnd() * 5) | 0) - 2;
      pxLine(g, cx, cy, nx, ny, 1, "rgba(50,50,48,0.35)");
      cx = nx;
      cy = ny;
    }
  }
  // Back wall with pipes and a loading doorway.
  g.fillStyle = "#565c63";
  g.fillRect(0, 0, W, L.WALL);
  g.fillStyle = "#4b5157";
  for (let x = 0; x < W; x += 40) g.fillRect(x, 0, 1, L.WALL - 4);
  g.fillRect(0, 14, W, 1);
  g.fillStyle = "#2f3337";
  g.fillRect(0, L.WALL - 4, W, 4);
  g.fillStyle = "rgba(0,0,0,0.25)";
  g.fillRect(0, L.WALL, W, 4);
  const asm = layout.zones.find((z) => z.id === "working");
  const doorW = 70;
  const doorX = Math.round(asm.x + asm.w / 2 - doorW / 2);
  g.fillStyle = "#2b2f33";
  g.fillRect(doorX - 4, 0, doorW + 8, L.WALL - 2);
  g.fillStyle = "#0d0f12";
  g.fillRect(doorX, 0, doorW, L.WALL - 2);
  g.fillStyle = "#16191d";
  for (let x = doorX + 4; x < doorX + doorW; x += 8) g.fillRect(x, 0, 1, L.WALL - 2);
  g.fillStyle = "rgba(0,0,0,0.3)";
  g.fillRect(doorX - 6, L.WALL, doorW + 12, 8);
  drawPipeH(g, 0, L.WALL - 16, doorX - 6, 7);
  drawPipeH(g, doorX + doorW + 6, L.WALL - 16, W - doorX - doorW - 6, 7);
  g.fillStyle = "#b4713d";
  g.fillRect(0, 9, W, 3);
  g.fillStyle = "#d4935d";
  g.fillRect(0, 9, W, 1);
  for (let px = 180; px < W; px += 260) {
    if (px > doorX - 10 && px < doorX + doorW + 10) continue;
    g.fillStyle = "#b4713d";
    g.fillRect(px, 9, 3, L.WALL - 25);
    g.fillStyle = "#d4935d";
    g.fillRect(px, 9, 1, L.WALL - 25);
  }
  for (const z of layout.zones) drawPipeV(g, z.x + z.w + Math.floor(L.GAP / 2) - 4, 0, 8, L.WALL);
  // Zones: tint, header band and yellow safety lines.
  for (const z of layout.zones) {
    g.fillStyle = z.tint;
    g.fillRect(z.x, L.WALL + 4, z.w, H - L.WALL - 8);
    g.fillStyle = "#e5b52e";
    g.fillRect(z.x + 2, L.WALL + 4, z.w - 4, 2);
    g.fillRect(z.x + 2, H - 6, z.w - 4, 2);
    g.fillRect(z.x, L.WALL + 6, 2, H - L.WALL - 12);
    g.fillRect(z.x + z.w - 2, L.WALL + 6, 2, H - L.WALL - 12);
  }
  const hazard = (x0, y0, w, hh) => {
    for (let y = 0; y < hh; y++) {
      for (let x = 0; x < w; x++) {
        g.fillStyle = ((x + y) >> 2) & 1 ? "#1a1a1a" : "#e5b52e";
        g.fillRect(x0 + x, y0 + y, 1, 1);
      }
    }
  };
  for (const z of layout.zones) hazard(z.x + z.w + Math.floor((L.GAP - 8) / 2), L.WALL + 4, 8, H - L.WALL - 8);
  hazard(4, L.WALL + 4, 8, H - L.WALL - 8);
  g.fillStyle = "#e5b52e";
  for (let x = 0; x < W; x += 12) {
    g.fillRect(x, beltY - 5, 7, 2);
    g.fillRect(x, beltY + L.BELT_H + 3, 7, 2);
  }
  for (const st of layout.stations.values()) {
    g.fillStyle = "rgba(0,0,0,0.07)";
    g.fillRect(st.x + 2, st.y + 2, L.SLOT_W - 6, L.SLOT_H - 4);
    g.fillStyle = "#3a3d40";
    g.fillRect(st.feet.x - 13, st.feet.y - 4, 46, 8);
    g.fillStyle = "#45494d";
    for (let x = st.feet.x - 12; x < st.feet.x + 32; x += 3) g.fillRect(x, st.feet.y - 3, 1, 6);
    g.fillStyle = "#e5b52e";
    const d = st.dock;
    g.fillRect(d.x - 9, d.y - 8, 18, 1);
    g.fillRect(d.x - 9, d.y + 7, 18, 1);
    g.fillRect(d.x - 9, d.y - 8, 1, 16);
    g.fillRect(d.x + 8, d.y - 8, 1, 16);
  }
  drawCrate(g, 14, H - 22);
  drawCrate(g, 14, H - 36);
  drawCrate(g, W - 32, H - 22);
  return c;
}

/* ---------------------------------------------------------------- drawing */

function drawMainBelt(g, layout, off) {
  const y = layout.beltY;
  const w = layout.W;
  g.fillStyle = "#1f2226";
  for (let lx = 20; lx < w; lx += 48) {
    g.fillRect(lx, y + L.BELT_H, 4, 5);
    g.fillRect(lx, y - 4, 4, 4);
  }
  g.fillStyle = "#a3acb5";
  g.fillRect(0, y, w, 3);
  g.fillStyle = "#cfd6dd";
  g.fillRect(0, y, w, 1);
  g.fillStyle = "#7c858f";
  g.fillRect(0, y + L.BELT_H - 3, w, 3);
  g.fillStyle = "#2a2c30";
  g.fillRect(0, y + 3, w, L.BELT_H - 6);
  g.fillStyle = "#3d4046";
  g.fillRect(0, y + 12, w, 2);
  const o1 = ((Math.floor(off) % 8) + 8) % 8;
  const o2 = ((-Math.floor(off) % 8) + 8) % 8;
  g.fillStyle = "#3a3d43";
  for (let sx = -8 + o1; sx < w; sx += 8) if (sx >= 0) g.fillRect(sx, y + 4, 2, 7);
  for (let sx = -8 + o2; sx < w; sx += 8) if (sx >= 0) g.fillRect(sx, y + 15, 2, 7);
  g.fillStyle = "#5b636d";
  for (let bx = 6; bx < w; bx += 16) {
    g.fillRect(bx, y + 1, 1, 1);
    g.fillRect(bx, y + L.BELT_H - 2, 1, 1);
  }
  g.fillStyle = "#6b7280";
  g.fillRect(0, y + 2, 4, L.BELT_H - 4);
  g.fillRect(w - 4, y + 2, 4, L.BELT_H - 4);
}

function drawSpur(g, st, off, moving) {
  const x0 = st.spurX - 7;
  const top = Math.min(st.spurTop, st.spurBottom);
  const bottom = Math.max(st.spurTop, st.spurBottom);
  const len = bottom - top;
  if (len <= 0) return;
  g.fillStyle = "#a3acb5";
  g.fillRect(x0, top, 2, len);
  g.fillStyle = "#7c858f";
  g.fillRect(x0 + 12, top, 2, len);
  g.fillStyle = "#2a2c30";
  g.fillRect(x0 + 2, top, 10, len);
  const dir = st.row === 0 ? 1 : -1;
  const o = moving ? (((Math.floor(off * dir) % 6) + 6) % 6) : 0;
  g.fillStyle = "#3a3d43";
  for (let y = top - 6 + o; y < bottom; y += 6) if (y >= top) g.fillRect(x0 + 2, y, 10, 2);
}

function drawScreen(g, x, y, w, hh, a, now, variant) {
  g.fillStyle = "#15181d";
  g.fillRect(x - 1, y - 1, w + 2, hh + 2);
  const st = a ? a.state : "idle";
  const bg = {
    working: "#0b2a22", thinking: "#0c1f3a", approval_needed: Math.floor(now * 4) % 2 ? "#4a0f0f" : "#2a0a0a",
    completed: "#0f3a1a", handoff: "#1e1636", awaiting: "#33290a",
  }[st] || "#10161d";
  g.fillStyle = bg;
  g.fillRect(x, y, w, hh);
  if (variant === "pulse") {
    g.fillStyle = st === "approval_needed" ? "#f87171" : "#4ade80";
    const phase = Math.floor(now * 12);
    let py = y + Math.floor(hh / 2);
    for (let i = 0; i < w; i++) {
      const k = (i + phase) % 12;
      const ny = y + Math.floor(hh / 2) + (k === 5 ? -3 : k === 6 ? 3 : k === 7 ? -1 : 0);
      g.fillRect(x + i, Math.min(py, ny), 1, Math.abs(ny - py) + 1);
      py = ny;
    }
    return;
  }
  if (st === "working" || st === "handoff") {
    const base = Math.floor(now * 5);
    const cols = ["#4ade80", "#22d3ee", "#facc15", "#a3e635"];
    const lines = Math.floor((hh - 1) / 2);
    for (let i = 0; i < lines; i++) {
      const n = hashStr(String((a ? a.variant : 0) + base + i));
      g.fillStyle = cols[n % cols.length];
      g.fillRect(x + 1 + (n % 3), y + 1 + i * 2, Math.min(w - 3, 3 + (n % (w - 4))), 1);
    }
  } else if (st === "thinking") {
    g.fillStyle = "#1e3a8a";
    for (let i = 2; i < w; i += 4) g.fillRect(x + i, y, 1, hh);
    for (let j = 2; j < hh; j += 4) g.fillRect(x, y + j, w, 1);
    if (Math.floor(now * 2) % 2) {
      g.fillStyle = "#bfdbfe";
      g.fillRect(x + 2 + (Math.floor(now * 3) % (w - 4)), y + Math.floor(hh / 2) - 1, 2, 2);
    }
  } else if (st === "approval_needed") {
    g.fillStyle = "#fecaca";
    g.fillRect(x + Math.floor(w / 2) - 1, y + 2, 2, hh - 6);
    g.fillRect(x + Math.floor(w / 2) - 1, y + hh - 3, 2, 1);
  } else if (st === "completed") {
    g.fillStyle = "#86efac";
    const cx = x + Math.floor(w / 2) - 4;
    const cy = y + Math.floor(hh / 2);
    for (const [px, py] of [[0, 0], [1, 1], [2, 2], [3, 1], [4, 0], [5, -1], [6, -2]]) g.fillRect(cx + px, cy + py, 1, 1);
  } else if (st === "awaiting") {
    if (Math.floor(now * 1.5) % 3 !== 2) {
      g.fillStyle = "#fde047";
      const cx = x + Math.floor(w / 2) - 2;
      const cy = y + Math.floor(hh / 2) - 3;
      for (const [px, py] of QUESTION_GLYPH) g.fillRect(cx + px, cy + py, 1, 1);
    }
  } else {
    g.fillStyle = "#334155";
    const t = Math.floor(now * 2);
    g.fillRect(x + 1 + (t % (w - 2)), y + 1 + ((t >> 2) % (hh - 2)), 1, 1);
  }
}

function drawBeacon(g, m, now) {
  const x = m.x + m.w - 16;
  const y = m.y - 12;
  const on = Math.floor(now * 6) % 2 === 0;
  const col = on ? "#ef4444" : "#f97316";
  g.save();
  g.globalCompositeOperation = "lighter";
  g.globalAlpha = 0.25 + 0.2 * Math.sin(now * 12);
  g.fillStyle = col;
  g.fillRect(x - 10, y - 10, 28, 26);
  g.globalAlpha = 0.35;
  g.fillRect(x - 4, y - 4, 16, 14);
  g.globalAlpha = 0.9;
  for (let k = 0; k < 6; k++) {
    const a = now * 3 + (k * Math.PI) / 3;
    pxLine(g, x + 4 + Math.cos(a) * 7, y + 4 + Math.sin(a) * 6, x + 4 + Math.cos(a) * 12, y + 4 + Math.sin(a) * 10, 1, "#fdba74");
  }
  g.restore();
  g.fillStyle = "#0b0d10";
  g.fillRect(x - 3, y + 7, 14, 6);
  g.fillRect(x - 1, y - 1, 10, 9);
  g.fillStyle = "#4b5563";
  g.fillRect(x - 2, y + 8, 12, 4);
  g.fillStyle = "#9ca3af";
  g.fillRect(x - 2, y + 8, 12, 1);
  g.fillStyle = col;
  g.fillRect(x, y + 1, 8, 7);
  g.fillRect(x + 1, y, 6, 1);
  g.fillStyle = "#fff7ed";
  g.fillRect(x + 2, y + 2, 2, 2);
}

function drawPlanning(g, m, a, now, working) {
  g.fillStyle = "#15181d";
  g.fillRect(m.x + 6, m.y, 36, 18);
  g.fillStyle = "#0b3b45";
  g.fillRect(m.x + 7, m.y + 1, 34, 16);
  g.fillStyle = "#22d3ee";
  const rnd = mulberry32(a ? a.variant : 3);
  for (let k = 0; k < 3; k++) {
    const rx = m.x + 9 + ((rnd() * 18) | 0);
    const ry = m.y + 3 + ((rnd() * 7) | 0);
    const rw = 5 + ((rnd() * 8) | 0);
    g.fillRect(rx, ry, rw, 1);
    g.fillRect(rx, ry, 1, 4);
    g.fillRect(rx + rw - 1, ry, 1, 4);
    g.fillRect(rx, ry + 4, rw, 1);
  }
  g.fillStyle = "#374151";
  g.fillRect(m.x + 22, m.y + 18, 4, 4);
  // Desk with a blueprint.
  g.fillStyle = "#5c3a1a";
  g.fillRect(m.x + 2, m.y + 24, 50, 2);
  g.fillStyle = "#a0703f";
  g.fillRect(m.x + 2, m.y + 26, 50, 10);
  g.fillStyle = "#8b5a2b";
  g.fillRect(m.x + 2, m.y + 36, 50, 5);
  g.fillStyle = "#5c3a1a";
  g.fillRect(m.x + 4, m.y + 41, 3, 8);
  g.fillRect(m.x + 47, m.y + 41, 3, 8);
  g.fillStyle = "#2563a8";
  g.fillRect(m.x + 8, m.y + 25, 30, 10);
  g.fillStyle = "#5b9be0";
  for (let i = 3; i < 30; i += 4) g.fillRect(m.x + 8 + i, m.y + 25, 1, 10);
  g.fillStyle = "#e0f2fe";
  g.fillRect(m.x + 11, m.y + 27, 10, 1);
  g.fillRect(m.x + 11, m.y + 27, 1, 5);
  g.fillRect(m.x + 24, m.y + 29, 9, 4);
  g.fillStyle = "#2563a8";
  g.fillRect(m.x + 25, m.y + 30, 7, 2);
  let tool = null;
  if (a && (working || a.state === "thinking")) {
    const px = m.x + 10 + Math.round(((Math.sin(now * 2) + 1) / 2) * 25);
    const py = m.y + 26 + Math.round(((Math.sin(now * 3.1) + 1) / 2) * 7);
    g.fillStyle = "#fef08a";
    g.fillRect(px, py, 2, 2);
    tool = { x: px, y: py };
  }
  // Light-grey computing cabinet.
  const cx = m.x + 54;
  g.fillStyle = "#0b0d10";
  g.fillRect(cx - 1, m.y - 1, 28, 50);
  g.fillStyle = "#c9d0d7";
  g.fillRect(cx, m.y, 26, 48);
  g.fillStyle = "#e6ebef";
  g.fillRect(cx, m.y, 26, 2);
  g.fillStyle = "#9aa3ad";
  g.fillRect(cx + 24, m.y, 2, 48);
  drawScreen(g, cx + 4, m.y + 6, 17, 10, a, now, "pulse");
  const blink = Math.floor(now * 3) % 2;
  g.fillStyle = blink ? "#ef4444" : "#7f1d1d";
  g.fillRect(cx + 5, m.y + 22, 3, 3);
  g.fillStyle = !blink ? "#22c55e" : "#14532d";
  g.fillRect(cx + 11, m.y + 22, 3, 3);
  g.fillStyle = "#facc15";
  g.fillRect(cx + 17, m.y + 22, 3, 3);
  g.fillStyle = "#9aa3ad";
  for (let vy = m.y + 30; vy < m.y + 44; vy += 3) g.fillRect(cx + 4, vy, 17, 1);
  return tool;
}

function drawAssembly(g, m, a, now, working) {
  // Workpiece on a stand.
  g.fillStyle = "#4b5563";
  g.fillRect(m.x + 30, m.y + 40, 14, 9);
  g.fillStyle = "#6b7280";
  g.fillRect(m.x + 30, m.y + 40, 14, 1);
  g.fillStyle = "#14532d";
  g.fillRect(m.x + 32, m.y + 34, 10, 6);
  g.fillStyle = "#cbd5e1";
  for (let px = m.x + 33; px < m.x + 42; px += 2) {
    g.fillRect(px, m.y + 33, 1, 1);
    g.fillRect(px, m.y + 40, 1, 1);
  }
  g.fillStyle = "#4ade80";
  g.fillRect(m.x + 34, m.y + 36, 3, 2);
  // Robotic arm.
  g.fillStyle = "#0b0d10";
  g.fillRect(m.x + 3, m.y + 37, 18, 13);
  g.fillStyle = "#4b5563";
  g.fillRect(m.x + 4, m.y + 38, 16, 11);
  g.fillStyle = "#6b7280";
  g.fillRect(m.x + 4, m.y + 38, 16, 2);
  g.fillStyle = "#e5b52e";
  g.fillRect(m.x + 6, m.y + 45, 12, 2);
  const osc = working ? Math.sin(now * 5) * 0.25 : 0;
  const osc2 = working ? Math.sin(now * 7.3) * 0.3 : 0;
  const shx = m.x + 12;
  const shy = m.y + 37;
  const a1 = -Math.PI / 2 + 0.15 + osc;
  const jx = shx + Math.cos(a1) * 22;
  const jy = shy + Math.sin(a1) * 22;
  const a2 = 0.75 + osc2;
  const ex = jx + Math.cos(a2) * 22;
  const ey = jy + Math.sin(a2) * 22;
  pxLine(g, shx - 3, shy + 1, jx - 3, jy, 1, "#111827");
  pxLine(g, shx, shy, jx, jy, 5, "#0b0d10");
  pxLine(g, jx, jy, ex, ey, 4, "#0b0d10");
  pxLine(g, shx, shy, jx, jy, 3, "#6b8f82");
  pxLine(g, jx, jy, ex, ey, 2, "#6b8f82");
  pxLine(g, shx - 1, shy, jx - 1, jy, 1, "#9bbdb0");
  g.fillStyle = "#0b0d10";
  g.fillRect(Math.round(jx) - 3, Math.round(jy) - 3, 6, 6);
  g.fillStyle = "#374151";
  g.fillRect(Math.round(jx) - 2, Math.round(jy) - 2, 4, 4);
  g.fillStyle = "#f59e0b";
  g.fillRect(Math.round(ex) - 3, Math.round(ey) - 2, 6, 3);
  g.fillStyle = "#cbd5e1";
  g.fillRect(Math.round(ex) - 1, Math.round(ey) + 1, 2, 3);
  // Console.
  const cx = m.x + 52;
  g.fillStyle = "#0b0d10";
  g.fillRect(cx - 1, m.y + 3, 28, 22);
  g.fillStyle = "#374151";
  g.fillRect(cx, m.y + 4, 26, 20);
  drawScreen(g, cx + 2, m.y + 6, 22, 15, a, now, "code");
  g.fillStyle = "#374151";
  g.fillRect(cx + 11, m.y + 24, 5, 14);
  g.fillStyle = "#4b5563";
  g.fillRect(cx + 4, m.y + 38, 19, 4);
  return working ? { x: Math.round(ex), y: Math.round(ey) + 3 } : null;
}

function drawQa(g, m, a, now, working) {
  const active = a && a.state !== "idle";
  if (active) {
    g.save();
    g.globalAlpha = 0.22;
    g.fillStyle = "#fde68a";
    for (let r = 0; r < 26; r++) g.fillRect(m.x + 28 - Math.floor(r * 0.8), m.y + 7 + r, 24 + Math.floor(r * 1.6), 1);
    g.restore();
  }
  g.fillStyle = "#0b0d10";
  g.fillRect(m.x + 1, m.y - 1, 5, 52);
  g.fillRect(m.x + 74, m.y - 1, 5, 52);
  g.fillRect(m.x + 1, m.y - 1, 78, 6);
  g.fillStyle = "#9aa3ad";
  g.fillRect(m.x + 2, m.y, 3, 50);
  g.fillRect(m.x + 75, m.y, 3, 50);
  g.fillStyle = "#6b7280";
  g.fillRect(m.x + 2, m.y, 76, 4);
  g.fillStyle = active ? "#fef9c3" : "#9ca3af";
  g.fillRect(m.x + 28, m.y + 4, 24, 3);
  // Table with clipboard, papers and a box.
  g.fillStyle = "#0b0d10";
  g.fillRect(m.x + 9, m.y + 32, 62, 10);
  g.fillStyle = "#b8bfc7";
  g.fillRect(m.x + 10, m.y + 33, 60, 5);
  g.fillStyle = "#7c858f";
  g.fillRect(m.x + 10, m.y + 38, 60, 3);
  g.fillRect(m.x + 12, m.y + 41, 3, 8);
  g.fillRect(m.x + 65, m.y + 41, 3, 8);
  g.fillStyle = "#8b5a2b";
  g.fillRect(m.x + 15, m.y + 24, 10, 12);
  g.fillStyle = "#f8fafc";
  g.fillRect(m.x + 16, m.y + 26, 8, 9);
  g.fillStyle = "#94a3b8";
  for (let ly = m.y + 28; ly < m.y + 34; ly += 2) g.fillRect(m.x + 17, ly, 6, 1);
  g.fillStyle = "#6b7280";
  g.fillRect(m.x + 18, m.y + 23, 4, 2);
  g.fillStyle = "#c08a4a";
  g.fillRect(m.x + 46, m.y + 24, 12, 10);
  g.fillStyle = "#d9a066";
  g.fillRect(m.x + 46, m.y + 24, 12, 3);
  g.fillStyle = "#e0f2fe";
  g.fillRect(m.x + 48, m.y + 29, 6, 3);
  drawScreen(g, m.x + 58, m.y + 12, 13, 9, a, now, "code");
  let tool = null;
  if (working) {
    const ly = m.y + 22 + (Math.floor(now * 20) % 14);
    g.fillStyle = "rgba(255,70,70,0.85)";
    g.fillRect(m.x + 12, ly, 56, 1);
    tool = { x: m.x + 12 + (Math.floor(now * 37) % 56), y: ly };
  }
  return tool;
}

function drawMachine(g, st, a, now, particles) {
  const m = st.machine;
  const working = Boolean(a && (a.state === "working" || a.state === "handoff"));
  g.fillStyle = "rgba(0,0,0,0.22)";
  g.fillRect(m.x + 3, m.y + m.h - 1, m.w - 2, 4);
  let tool = null;
  const skin = a ? a.zone : st.zone;
  if (skin === "planning") tool = drawPlanning(g, m, a, now, working);
  else if (skin === "assembly") tool = drawAssembly(g, m, a, now, working);
  else tool = drawQa(g, m, a, now, working);
  if (tool && working && Math.random() < 0.5) {
    const colors = ["#fff7ae", "#fde047", "#fb923c", "#ffffff"];
    const n = 1 + ((Math.random() * 3) | 0);
    for (let i = 0; i < n; i++) {
      particles.push({
        kind: "spark", x: tool.x, y: tool.y, vx: (Math.random() - 0.5) * 70, vy: -10 - Math.random() * 45,
        g: 130, life: 0.3 + Math.random() * 0.25, max: 0.55, color: colors[(Math.random() * colors.length) | 0],
      });
    }
  }
  if (a && a.state === "approval_needed") drawBeacon(g, m, now);
  if (a && a.state === "completed") {
    const age = now - a.completedAt;
    if (age < 3 && Math.random() < 0.35) {
      particles.push({
        kind: "steam", x: m.x + m.w - 6, y: m.y + 2, vx: (Math.random() - 0.5) * 8, vy: -14 - Math.random() * 6,
        g: 0, life: 1.2, max: 1.2, color: "#f8fafc",
      });
    }
    drawCheckBadge(g, m.x + m.w - 14, m.y + m.h - 14);
  }
  if (a && a.state === "awaiting") drawQuestionBadge(g, m.x + m.w - 14, m.y + m.h - 14);
}

function drawBubble(g, fx, fy, now, kind) {
  const bx = fx - 22;
  const by = fy - 46;
  g.fillStyle = "#0b0d10";
  g.fillRect(bx + 1, by, 19, 15);
  g.fillRect(bx, by + 1, 21, 13);
  g.fillRect(bx + 13, by + 15, 4, 2);
  g.fillRect(bx + 16, by + 17, 2, 1);
  g.fillStyle = "#f8fafc";
  g.fillRect(bx + 1, by + 1, 19, 13);
  g.fillRect(bx + 14, by + 14, 2, 2);
  if (kind === "ask") {
    g.fillStyle = Math.floor(now * 2) % 2 ? "#ca8a04" : "#a16207";
    for (const [px, py] of QUESTION_GLYPH) g.fillRect(bx + 8 + px, by + 4 + py, 1, 1);
    return;
  }
  if (kind === "dots") {
    g.fillStyle = "#334155";
    for (let k = 0; k < 3; k++) if (Math.floor(now * 3) % 4 > k) g.fillRect(bx + 5 + k * 4, by + 7, 2, 2);
    return;
  }
  const cx = bx + 10;
  const cy = by + 7;
  const ang = Math.floor(now * 8) * (Math.PI / 12);
  g.fillStyle = "#475569";
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= 3.3 && d > 1.3) g.fillRect(cx + dx, cy + dy, 1, 1);
    }
  }
  for (let k = 0; k < 6; k++) {
    const a = ang + (k * Math.PI) / 3;
    g.fillRect(Math.round(cx + Math.cos(a) * 4.6) - 1, Math.round(cy + Math.sin(a) * 4.6) - 1, 2, 2);
  }
  g.fillStyle = "#94a3b8";
  g.fillRect(bx + 3, by + 3, 2, 2);
  g.fillRect(bx + 3, by + 10, 1, 1);
}

function drawAgent(g, a, st, now, isHover, isSel) {
  const zone = ZONE_BY_ID[a.zone];
  const kind = agentKind(a);
  const fx = Math.round(a.vx == null ? st.feet.x : a.vx);
  const fy = st.feet.y;
  let bob = 0;
  if (a.state === "idle") bob = Math.floor(now * 1.5 + a.order) % 2;
  const sx = fx - 10;
  const sy = fy - 27 - bob;
  g.fillStyle = "rgba(0,0,0,0.35)";
  g.fillRect(fx - 7, fy - 1, 14, 3);
  if (isSel) {
    g.fillStyle = "#fde047";
    g.fillRect(fx - 10, fy - 4, 20, 1);
    g.fillRect(fx - 10, fy + 3, 20, 1);
    g.fillRect(fx - 11, fy - 3, 1, 6);
    g.fillRect(fx + 10, fy - 3, 1, 6);
  }
  const [pose, frame] = poseFor(a, now);
  g.drawImage(charSprite(kind, zone, a.variant, pose, frame, eyeColor(a.state)), sx, sy);
  const since = now - a.stateSince;
  if (a.state === "idle") {
    const clipboard = Math.floor((now + a.order * 1.7) / 4) % 2 === 0;
    const hx = sx + 15;
    const hy = sy + 16;
    if (clipboard) {
      g.fillStyle = "#0b0d10";
      g.fillRect(hx - 1, hy - 1, 7, 9);
      g.fillStyle = "#8b5a2b";
      g.fillRect(hx, hy, 5, 7);
      g.fillStyle = "#f3f4f6";
      g.fillRect(hx + 1, hy + 1, 3, 5);
    } else {
      g.fillStyle = "#0b0d10";
      g.fillRect(hx - 1, hy - 1, 6, 6);
      g.fillStyle = "#f5f5f4";
      g.fillRect(hx, hy, 4, 4);
      g.fillStyle = "#6b3f1d";
      g.fillRect(hx, hy, 4, 1);
      g.fillStyle = "rgba(255,255,255,0.7)";
      g.fillRect(hx + 1 + (Math.floor(now * 2) % 2), hy - 3 - (Math.floor(now * 2) % 3), 1, 1);
    }
  } else if (a.state === "handoff" && since < 1.1) {
    drawCube(g, fx - 5, sy - 9, now, ZONE_BY_ID[a.zone].color);
  }
  if (a.state === "thinking") drawBubble(g, fx, fy, now, "gear");
  if (a.state === "awaiting") drawBubble(g, fx, fy, now, "ask");
  if (a.state === "approval_needed" && Math.floor(now * 4) % 2 === 0) {
    g.fillStyle = "#0b0d10";
    g.fillRect(fx + 6, sy - 12, 9, 11);
    g.fillStyle = "#dc2626";
    g.fillRect(fx + 7, sy - 11, 7, 9);
    g.fillStyle = "#fef2f2";
    g.fillRect(fx + 10, sy - 10, 1, 4);
    g.fillRect(fx + 10, sy - 5, 1, 1);
  }
  if (isSel || isHover) {
    const blink = isSel ? Math.floor(now * 3) % 3 !== 0 : true;
    if (blink) {
      const ay = sy - 8 - (Math.floor(now * 3) % 2);
      g.fillStyle = "#0b0d10";
      g.fillRect(fx - 4, ay - 1, 9, 5);
      g.fillStyle = isSel ? "#fde047" : "#ffffff";
      g.fillRect(fx - 3, ay, 7, 1);
      g.fillRect(fx - 2, ay + 1, 5, 1);
      g.fillRect(fx - 1, ay + 2, 3, 1);
      g.fillRect(fx, ay + 3, 1, 1);
    }
  }
}

function drawCube(g, x, y, now, glow) {
  g.save();
  g.globalCompositeOperation = "lighter";
  g.globalAlpha = 0.28 + 0.15 * Math.sin(now * 9 + x);
  g.fillStyle = glow || "#38bdf8";
  g.fillRect(x - 5, y - 5, 21, 21);
  g.globalAlpha = 0.35;
  g.fillRect(x - 2, y - 2, 15, 15);
  g.restore();
  g.fillStyle = "#0b0d10";
  g.fillRect(x - 1, y - 1, 13, 13);
  g.fillStyle = "#93c5fd";
  g.fillRect(x + 2, y, 9, 1);
  g.fillRect(x + 1, y + 1, 9, 1);
  g.fillRect(x, y + 2, 9, 1);
  g.fillStyle = "#3b82f6";
  g.fillRect(x, y + 3, 9, 8);
  g.fillStyle = "#1d4ed8";
  g.fillRect(x + 9, y + 1, 2, 10);
  g.fillStyle = "#e0f2fe";
  g.fillRect(x, y + 3, 9, 1);
  g.fillRect(x + 1, y + 5, 1, 4);
}

function drawBox(g, x, y, kind) {
  g.fillStyle = "#0b0d10";
  g.fillRect(x - 1, y - 1, 12, 11);
  g.fillStyle = "#c08a4a";
  g.fillRect(x, y, 10, 9);
  g.fillStyle = "#d9a066";
  g.fillRect(x, y, 10, 3);
  g.fillStyle = "#f1e3c0";
  g.fillRect(x + 4, y, 2, 4);
  g.fillStyle = "#8a5a2b";
  g.fillRect(x + 9, y, 1, 9);
  g.fillStyle = kind === "qa" ? "#bbf7d0" : "#e0f2fe";
  g.fillRect(x + 1, y + 4, 6, 4);
  g.fillStyle = kind === "qa" ? "#16a34a" : "#3b82f6";
  g.fillRect(x + 2, y + 5, 4, 1);
  g.fillRect(x + 2, y + 7, 3, 1);
}

function drawEnvelope(g, x, y, now) {
  g.save();
  g.globalCompositeOperation = "lighter";
  g.globalAlpha = 0.25 + 0.12 * Math.sin(now * 10 + x);
  g.fillStyle = "#fbbf24";
  g.fillRect(x - 4, y - 3, 20, 16);
  g.restore();
  g.fillStyle = "#0b0d10";
  g.fillRect(x - 1, y, 14, 11);
  g.fillStyle = "#f8fafc";
  g.fillRect(x, y + 1, 12, 9);
  g.fillStyle = "#cbd5e1";
  for (let i = 0; i < 5; i++) {
    g.fillRect(x + i, y + 1 + i, 1, 1);
    g.fillRect(x + 11 - i, y + 1 + i, 1, 1);
  }
  g.fillStyle = "#dc2626";
  g.fillRect(x + 5, y + 5, 2, 2);
}

function drawPackage(g, p, now) {
  const x = Math.round(p.x) - 5;
  const y = Math.round(p.y) - 6;
  if (p.kind === "order") {
    drawEnvelope(g, x, y, now);
    return;
  }
  if (p.zone === "planning") {
    drawCube(g, x, y, now, "#38bdf8");
    return;
  }
  g.save();
  g.globalCompositeOperation = "lighter";
  g.globalAlpha = 0.22 + 0.12 * Math.sin(now * 10 + p.born);
  g.fillStyle = p.color;
  g.fillRect(x - 4, y - 4, 18, 17);
  g.restore();
  drawBox(g, x, y, p.zone);
}

/* ----------------------------------------------------------------- engine */

function createWorld() {
  return {
    agents: new Map(), order: 0, packages: [], particles: [], pendingXp: [], attention: [], log: [], seq: 0,
    layout: null, floor: null, layoutDirty: true, beltOff: 0,
  };
}

function fitText(g, text, maxW) {
  if (g.measureText(text).width <= maxW) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (g.measureText(text.slice(0, mid) + "…").width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + "…";
}

function screenPlate(g, x, y, w, hh, border, fill) {
  g.fillStyle = "#0b0d10";
  g.fillRect(Math.round(x - 2), Math.round(y - 2), Math.round(w + 4), Math.round(hh + 4));
  g.fillStyle = border;
  g.fillRect(Math.round(x - 1), Math.round(y - 1), Math.round(w + 2), Math.round(hh + 2));
  g.fillStyle = fill;
  g.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(hh));
}

function createEngine(cb) {
  const E = {
    world: createWorld(),
    view: { x: 0, y: 0, S: 2 },
    autoFit: true,
    inset: 0,
    canvas: null, g: null, dpr: 1, cssW: 0, cssH: 0,
    replay: { events: [], idx: 0, simT: 0, playing: false, speed: 1, demo: false },
    live: false, hover: null, selected: null, drag: null, lastTs: 0, lastInfo: 0,
  };

  function info() {
    const R = E.replay;
    return { idx: R.idx, total: R.events.length, t: R.simT, playing: R.playing, speed: R.speed, demo: R.demo };
  }
  function relayout() {
    const w = E.world;
    w.layout = computeLayout(w.agents);
    w.floor = renderFloor(w.layout);
    w.layoutDirty = false;
    if (E.autoFit) fit();
    else clampView();
  }
  function usableHeight() {
    if (!E.canvas) return 0;
    const inset = Math.min(E.inset * E.dpr, E.canvas.height * 0.45);
    return Math.max(E.canvas.height * 0.4, E.canvas.height - inset);
  }
  // Integer device-pixel scales keep pixels square; below 3x, quarter steps avoid leaving half the screen empty.
  function snapScale(S) {
    return S >= 3 ? Math.floor(S) : Math.floor(S * 4) / 4;
  }
  function applyScale(S) {
    E.view.S = clamp(snapScale(S + 1e-6), 1, 16);
  }
  function fit() {
    const lay = E.world.layout;
    if (!lay || !E.canvas || !E.canvas.width) return;
    applyScale(Math.max(1, Math.min(E.canvas.width / lay.W, usableHeight() / lay.H)));
    E.view.x = 0;
    E.view.y = 0;
    clampView();
  }
  function clampView() {
    const lay = E.world.layout;
    if (!lay || !E.canvas) return;
    const vw = E.canvas.width / E.view.S;
    const vhUse = usableHeight() / E.view.S;
    const vhAll = E.canvas.height / E.view.S;
    E.view.x = vw >= lay.W ? (lay.W - vw) / 2 : clamp(E.view.x, 0, lay.W - vw);
    // The factory sits at the top of its stage; the session panel lives below it.
    E.view.y = vhUse >= lay.H ? 0 : clamp(E.view.y, 0, Math.max(0, lay.H - vhAll + (vhAll - vhUse)));
  }
  function toWorld(cssX, cssY) {
    return { x: E.view.x + (cssX * E.dpr) / E.view.S, y: E.view.y + (cssY * E.dpr) / E.view.S };
  }
  function toScreen(wx, wy) {
    return { x: (wx - E.view.x) * E.view.S, y: (wy - E.view.y) * E.view.S };
  }
  function hitTest(cssX, cssY) {
    const lay = E.world.layout;
    if (!lay) return null;
    const p = toWorld(cssX, cssY);
    for (const [id, st] of lay.stations) {
      const a = E.world.agents.get(id);
      if (!a) continue;
      const fx = a.vx == null ? st.feet.x : a.vx;
      if (p.x >= fx - 11 && p.x <= fx + 11 && p.y >= st.feet.y - 32 && p.y <= st.feet.y + 4) return id;
      const m = st.machine;
      if (p.x >= m.x && p.x <= m.x + m.w && p.y >= m.y - 12 && p.y <= m.y + m.h) return id;
      const pl = st.plate;
      if (p.x >= pl.x - 44 && p.x <= pl.x + 44 && p.y >= pl.y - 11 && p.y <= pl.y + 11) return id;
    }
    return null;
  }

  function advanceReplay(now, dt) {
    const R = E.replay;
    if (E.live || !R.playing) return;
    R.simT += dt * R.speed;
    let changed = false;
    while (R.idx < R.events.length && R.events[R.idx].__t <= R.simT) {
      applyEvent(E.world, R.events[R.idx], now, true);
      R.idx += 1;
      changed = true;
    }
    if (R.idx >= R.events.length) {
      R.playing = false;
      cb.onReplay(info());
    } else if (now - E.lastInfo > 0.25) {
      E.lastInfo = now;
      cb.onReplay(info());
    }
    if (changed) cb.onChange();
  }

  function simulate(now, dt) {
    const w = E.world;
    const lay = w.layout;
    const speedMul = E.live ? 1 : E.replay.speed;
    let anyWorking = false;
    for (const a of w.agents.values()) {
      const st = lay && lay.stations.get(a.id);
      if (!st) continue;
      const target = st.feet.x + (a.state === "idle" ? 22 : 0);
      if (a.vx == null) a.vx = target;
      a.vx += (target - a.vx) * Math.min(1, dt * 6);
      if (a.state === "working" || a.state === "handoff") anyWorking = true;
      if (a.background && a.background.length) {
        anyWorking = true;
        // Background work: a thin puff of smoke rises from the machine.
        if (Math.random() < dt * 1.4) {
          w.particles.push({
            kind: "text", text: "∘", x: st.machine.x + st.machine.w - 6 + Math.random() * 4, y: st.machine.y - 2,
            vx: (Math.random() - 0.5) * 3, vy: -7, g: 0, life: 1.8, max: 1.8, color: "#9ca3af",
          });
        }
      }
      if (a.state === "working" && agentKind(a) === "robot" && Math.random() < dt * 1.6) {
        w.particles.push({
          kind: "code", text: CODE_TOKENS[(Math.random() * CODE_TOKENS.length) | 0], x: st.feet.x + 12 + Math.random() * 8,
          y: st.feet.y - 26, vx: 0, vy: -9, g: 0, life: 1.6, max: 1.6, color: "#67e8f9",
        });
      }
    }
    const moving = anyWorking || w.packages.length > 0;
    if (moving) w.beltOff += dt * 18 * speedMul;
    const keep = [];
    for (const p of w.packages) {
      const path = lay ? packagePath(lay, p.from, p.to) : null;
      if (!path) continue;
      const len = pathLength(path);
      p.d += dt * 80 * speedMul;
      if (p.d >= len) {
        const b = w.agents.get(p.to);
        if (b) b.receivedAt = now;
        const end = path[path.length - 1];
        w.particles.push({ kind: "ring", x: end.x, y: end.y, life: 0.6, max: 0.6, color: p.color });
        continue;
      }
      const pt = pointAt(path, p.d);
      p.x = pt.x;
      p.y = pt.y;
      keep.push(p);
    }
    w.packages = keep;
    for (const x of w.pendingXp) {
      const st = lay && lay.stations.get(x.id);
      if (st) {
        w.particles.push({ kind: "pill", text: "✓ TERMINADO", x: st.machine.x + st.machine.w / 2, y: st.machine.y - 4, life: 3.5, max: 3.5 });
      }
    }
    w.pendingXp = [];
    const parts = [];
    for (const p of w.particles) {
      p.life -= dt;
      if (p.life <= 0) continue;
      if (p.vx != null) {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vy += (p.g || 0) * dt;
      }
      parts.push(p);
    }
    w.particles = parts.length > 800 ? parts.slice(parts.length - 800) : parts;
  }

  function renderText(g, lay, now) {
    const w = E.world;
    const S = E.view.S;
    const dpr = E.dpr;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.textBaseline = "middle";
    g.lineJoin = "round";
    // Zone titles.
    const tfs = Math.round(clamp(6.5 * S, 11 * dpr, 22 * dpr));
    g.font = "900 " + tfs + "px " + MONO;
    g.textAlign = "center";
    for (const z of lay.zones) {
      g.strokeStyle = "#0b0d10";
      g.lineWidth = Math.max(3, Math.round(tfs / 4));
      if (z.count === 0) {
        // Narrow empty zone: its name runs vertically down the strip.
        const q = toScreen(z.x + z.w / 2, lay.beltY / 2 + L.WALL / 2);
        g.save();
        g.translate(q.x, q.y);
        g.rotate(-Math.PI / 2);
        g.font = "900 " + Math.round(tfs * 0.8) + "px " + MONO;
        const label = fitText(g, z.label + " · VACÍA", (lay.beltY - L.WALL - 12) * S);
        g.strokeText(label, 0, 0);
        g.fillStyle = "rgba(248,250,252,0.7)";
        g.fillText(label, 0, 0);
        g.restore();
        continue;
      }
      const p = toScreen(z.x + z.w / 2, L.WALL + L.HEAD / 2 + 2);
      const label = fitText(g, z.label, z.w * S - 8 * dpr);
      g.strokeText(label, p.x, p.y);
      g.fillStyle = "#f8fafc";
      g.fillText(label, p.x, p.y);
    }
    // Station name plates: name + current task.
    const f1 = Math.round(clamp(4.4 * S, 9 * dpr, 14 * dpr));
    const f2 = Math.round(clamp(3.8 * S, 8 * dpr, 12 * dpr));
    for (const [id, st] of lay.stations) {
      const a = w.agents.get(id);
      if (!a) continue;
      const c = toScreen(st.plate.x, st.plate.y);
      const pw = 100 * S;
      const ph = f1 + f2 + 8 * dpr;
      const sel = E.selected === id;
      screenPlate(g, c.x - pw / 2, c.y - ph / 2, pw, ph, sel ? "#fde047" : "#4a5d7e", sel ? "#2b2a12" : "#1c2536");
      g.fillStyle = STATE_INFO[a.state].color;
      g.fillRect(Math.round(c.x - pw / 2), Math.round(c.y - ph / 2), Math.round(3 * dpr), Math.round(ph));
      g.textAlign = "center";
      g.font = "800 " + f1 + "px " + MONO;
      g.fillStyle = "#fbbf24";
      g.fillText(fitText(g, a.name, pw - 10 * dpr), c.x, c.y - f2 / 2 - dpr);
      g.font = "600 " + f2 + "px " + MONO;
      g.fillStyle = "#e5e7eb";
      const task = plateLine(a);
      g.fillText(fitText(g, task, pw - 10 * dpr), c.x, c.y + f1 / 2 + dpr);
      if (a.state === "approval_needed") {
        const m = st.machine;
        const q = toScreen(m.x + m.w + 2, m.y - 8);
        g.font = "800 " + f2 + "px " + MONO;
        const asks = a.approval && (a.approval.kind === "question" || a.approval.kind === "text_question");
        const t = (asks ? "Pregunta" : "Permiso") + (a.waitingSince ? " · " + humanDur(Date.now() - a.waitingSince) : " pendiente");
        const tw = g.measureText(t).width;
        g.textAlign = "left";
        screenPlate(g, q.x, q.y - f2 / 2 - 3 * dpr, tw + 10 * dpr, f2 + 6 * dpr, "#7c2d12", "#1f1410");
        g.fillStyle = "#fb923c";
        g.fillText(t, q.x + 5 * dpr, q.y);
      }
    }
    // Background badges: how many processes each station keeps running in the background.
    g.font = "800 " + f2 + "px " + MONO;
    g.textAlign = "left";
    for (const [id, st] of lay.stations) {
      const a = w.agents.get(id);
      if (!a || !a.background || !a.background.length) continue;
      const m = st.machine;
      const q = toScreen(m.x - 2, m.y + 4);
      const t = "⚙" + a.background.length;
      const tw = g.measureText(t).width;
      screenPlate(g, q.x, q.y - f2 / 2 - 3 * dpr, tw + 10 * dpr, f2 + 6 * dpr, "#38bdf8", "#0f1c2e");
      g.fillStyle = "#7dd3fc";
      g.fillText(t, q.x + 5 * dpr, q.y);
    }
    // Package labels.
    g.font = "700 " + f2 + "px " + MONO;
    g.textAlign = "center";
    for (const p of w.packages) {
      if (p.x == null) continue;
      const q = toScreen(p.x, p.y - 14);
      const tw = g.measureText(p.label).width;
      screenPlate(g, q.x - tw / 2 - 5 * dpr, q.y - f2 / 2 - 3 * dpr, tw + 10 * dpr, f2 + 6 * dpr, "#38bdf8", "#0f1c2e");
      g.fillStyle = "#e0f2fe";
      g.fillText(p.label, q.x, q.y);
    }
    for (const p of w.particles) {
      if (p.kind === "text" || p.kind === "code") {
        const q = toScreen(p.x, p.y);
        g.font = (p.kind === "code" ? "600 " + f2 : "900 " + f1) + "px " + MONO;
        g.globalAlpha = clamp((p.life / p.max) * 1.5, 0, 1);
        g.fillStyle = "#0b0d10";
        g.fillText(p.text, q.x + dpr, q.y + dpr);
        g.fillStyle = p.color;
        g.fillText(p.text, q.x, q.y);
        g.globalAlpha = 1;
      } else if (p.kind === "pill") {
        const q = toScreen(p.x, p.y);
        g.font = "800 " + f2 + "px " + MONO;
        const tw = g.measureText(p.text).width;
        g.globalAlpha = clamp((p.life / p.max) * 2, 0, 1);
        screenPlate(g, q.x - tw / 2 - 6 * dpr, q.y - f2 / 2 - 3 * dpr, tw + 12 * dpr, f2 + 6 * dpr, "#16a34a", "#0f2a18");
        g.fillStyle = "#86efac";
        g.fillText(p.text, q.x, q.y);
        g.globalAlpha = 1;
      }
    }
  }

  function render(now) {
    const g = E.g;
    const c = E.canvas;
    const w = E.world;
    const lay = w.layout;
    if (!g || !c || !lay) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.imageSmoothingEnabled = false;
    g.fillStyle = "#15171b";
    g.fillRect(0, 0, c.width, c.height);
    const S = E.view.S;
    g.setTransform(S, 0, 0, S, Math.round(-E.view.x * S), Math.round(-E.view.y * S));
    g.imageSmoothingEnabled = false;
    g.drawImage(w.floor, 0, 0);
    drawMainBelt(g, lay, w.beltOff);
    for (const [id, st] of lay.stations) {
      const a = w.agents.get(id);
      const busy = a && (a.state === "working" || a.state === "handoff" || now - a.receivedAt < 1.5);
      drawSpur(g, st, w.beltOff, busy || w.packages.some((p) => p.from === id || p.to === id));
    }
    for (const p of w.packages) if (p.x != null) drawPackage(g, p, now);
    for (const [id, st] of lay.stations) drawMachine(g, st, w.agents.get(id), now, w.particles);
    for (const [id, st] of lay.stations) {
      const a = w.agents.get(id);
      if (!a) continue;
      if (now - a.receivedAt < 0.7) {
        g.save();
        g.globalCompositeOperation = "lighter";
        g.globalAlpha = 0.5 * (1 - (now - a.receivedAt) / 0.7);
        g.fillStyle = ZONE_BY_ID[a.zone].color;
        g.fillRect(st.dock.x - 10, st.dock.y - 9, 20, 18);
        g.restore();
      }
      drawAgent(g, a, st, now, E.hover === id, E.selected === id);
    }
    for (const p of w.particles) {
      if (p.kind === "spark") {
        g.fillStyle = p.color;
        g.fillRect(Math.round(p.x), Math.round(p.y), 1, 1);
      } else if (p.kind === "steam") {
        const k = 1 - p.life / p.max;
        const s = Math.round(2 + k * 5);
        g.save();
        g.globalAlpha = 0.6 * (1 - k);
        g.fillStyle = p.color;
        g.fillRect(Math.round(p.x - s / 2), Math.round(p.y - s / 2), s, s);
        g.restore();
      } else if (p.kind === "ring") {
        const k = 1 - p.life / p.max;
        const r = Math.round(5 + k * 12);
        g.save();
        g.globalAlpha = 1 - k;
        g.fillStyle = p.color;
        g.fillRect(Math.round(p.x) - r, Math.round(p.y) - r, r * 2, 1);
        g.fillRect(Math.round(p.x) - r, Math.round(p.y) + r, r * 2, 1);
        g.fillRect(Math.round(p.x) - r, Math.round(p.y) - r, 1, r * 2);
        g.fillRect(Math.round(p.x) + r, Math.round(p.y) - r, 1, r * 2 + 1);
        g.restore();
      }
    }
    // Screen-space text keeps labels crisp at every zoom level.
    renderText(g, lay, now);
  }

  function tick(ts) {
    const now = ts / 1000;
    const dt = E.lastTs ? Math.min(0.1, Math.max(0, now - E.lastTs)) : 1 / 60;
    E.lastTs = now;
    advanceReplay(now, dt);
    if (!E.live && E.world.attention.length) E.world.attention = [];
    if (E.world.layoutDirty) relayout();
    simulate(now, dt);
    if (E.visible !== false) render(now);
  }

  const api = {
    E,
    tick,
    attach(canvas) {
      E.canvas = canvas;
      E.g = canvas ? canvas.getContext("2d") : null;
    },
    resize(cssW, cssH) {
      if (!E.canvas) return;
      E.dpr = Math.max(1, Math.round((typeof window !== "undefined" && window.devicePixelRatio) || 1));
      E.cssW = cssW;
      E.cssH = cssH;
      E.canvas.width = Math.max(1, Math.floor(cssW * E.dpr));
      E.canvas.height = Math.max(1, Math.floor(cssH * E.dpr));
      if (E.autoFit) fit();
      else clampView();
    },
    loadReplay(events, demo) {
      const R = E.replay;
      R.events = events;
      R.idx = 0;
      R.simT = events.length ? events[0].__t - 0.3 : 0;
      R.playing = false;
      R.demo = Boolean(demo);
      E.world = createWorld();
      cb.onReplay(info());
      cb.onChange();
    },
    play() {
      const R = E.replay;
      if (E.live) return;
      if (R.idx >= R.events.length) api.reset();
      R.playing = true;
      cb.onReplay(info());
    },
    pause() {
      E.replay.playing = false;
      cb.onReplay(info());
    },
    stepOnce() {
      const R = E.replay;
      if (E.live || R.idx >= R.events.length) return;
      R.playing = false;
      const ev = R.events[R.idx];
      R.simT = ev.__t;
      applyEvent(E.world, ev, performance.now() / 1000, true);
      R.idx += 1;
      cb.onReplay(info());
      cb.onChange();
    },
    reset() {
      const R = E.replay;
      R.idx = 0;
      R.simT = R.events.length ? R.events[0].__t - 0.3 : 0;
      R.playing = false;
      E.world = createWorld();
      cb.onReplay(info());
      cb.onChange();
    },
    setSpeed(s) {
      E.replay.speed = s;
      cb.onReplay(info());
    },
    enterLive() {
      E.live = true;
      E.replay.playing = false;
      E.world = createWorld();
      cb.onChange();
    },
    applySnapshot(snap) {
      E.world = createWorld();
      const now = performance.now() / 1000;
      const agents = snap && Array.isArray(snap.agents) ? snap.agents : [];
      for (const ev of agents) if (ev && typeof ev === "object") applyEvent(E.world, ev, now, false);
      E.world.log = [];
      const log = snap && Array.isArray(snap.log) ? snap.log : [];
      for (const ev of log.slice(-30)) {
        if (!ev || typeof ev !== "object") continue;
        const a = E.world.agents.get(clip(ev.agentId, 80));
        pushLog(E.world, {
          at: now, id: clip(ev.agentId, 80), name: a ? a.name : clip(ev.name || ev.agentId, 48),
          state: normalizeState(ev.state) || "idle", text: clip(ev.message || ev.currentTask || "", 160), xp: 0,
        });
      }
      cb.onChange();
    },
    applyLive(ev) {
      if (!ev || typeof ev !== "object") return;
      applyEvent(E.world, ev, performance.now() / 1000, true);
      const w = E.world;
      if (w.attention.length) {
        // Only live events raise a desktop notice: the snapshot on connect and replays stay silent.
        if (E.live && cb.onAttention) for (const id of w.attention) if (w.agents.has(id)) cb.onAttention(w.agents.get(id));
        w.attention = [];
      }
      cb.onChange();
    },
    /** The table view hides the plant: stop painting it (the world keeps updating). */
    setVisible(v) {
      E.visible = v;
    },
    select(id) {
      E.selected = id;
    },
    /** CSS height the world takes when fitted into cssW × maxCssH, with the same snapping fit() applies. */
    fittedHeight(cssW, maxCssH) {
      const lay = E.world.layout;
      if (!lay || !cssW) return maxCssH;
      const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
      const S = clamp(snapScale(Math.max(1, Math.min((cssW * dpr) / lay.W, (maxCssH * dpr) / lay.H)) + 1e-6), 1, 16);
      return Math.min(maxCssH, Math.ceil((lay.H * S) / dpr) + 2);
    },
    setInset(px) {
      E.inset = px;
      if (E.autoFit) fit();
      else clampView();
    },
    zoomBy(delta) {
      const lay = E.world.layout;
      if (!lay || !E.canvas) return;
      const cx = E.view.x + E.canvas.width / E.view.S / 2;
      const cy = E.view.y + E.canvas.height / E.view.S / 2;
      applyScale(E.view.S + delta * (E.view.S + delta * 0.5 < 3 ? 0.5 : 1));
      E.autoFit = false;
      E.view.x = cx - E.canvas.width / E.view.S / 2;
      E.view.y = cy - E.canvas.height / E.view.S / 2;
      clampView();
    },
    fit() {
      E.autoFit = true;
      fit();
    },
    panBy(dxWorld, dyWorld) {
      E.view.x += dxWorld;
      E.view.y += dyWorld;
      E.autoFit = false;
      clampView();
    },
    hitTest,
    pointerDown(cssX, cssY) {
      E.drag = { x: cssX, y: cssY, vx: E.view.x, vy: E.view.y, moved: false };
    },
    pointerMove(cssX, cssY) {
      if (E.drag) {
        const dx = cssX - E.drag.x;
        const dy = cssY - E.drag.y;
        if (!E.drag.moved && Math.abs(dx) + Math.abs(dy) > 4) E.drag.moved = true;
        if (E.drag.moved) {
          E.view.x = E.drag.vx - (dx * E.dpr) / E.view.S;
          E.view.y = E.drag.vy - (dy * E.dpr) / E.view.S;
          E.autoFit = false;
          clampView();
          return "grabbing";
        }
      }
      E.hover = hitTest(cssX, cssY);
      return E.hover ? "pointer" : "grab";
    },
    pointerUp(cssX, cssY) {
      const wasDrag = E.drag && E.drag.moved;
      E.drag = null;
      if (wasDrag) return undefined;
      return hitTest(cssX, cssY);
    },
    pointerLeave() {
      E.hover = null;
      E.drag = null;
    },
  };
  return api;
}

/* -------------------------------------------------------------- demo data */

function buildDemoEvents() {
  const A = {
    planner: { name: "DEMO-41 · Diseño de facturas", zone: "planning", role: "Sesión principal", avatar: "scientist", ticket: "DEMO-41" },
    scout: { name: "Explorar el módulo", zone: "planning", role: "scout", avatar: "robot" },
    b1: { name: "DEMO-42 · API de facturas", zone: "assembly", role: "Sesión principal", avatar: "scientist", ticket: "DEMO-42" },
    b2: { name: "DEMO-43 · Formulario", zone: "assembly", role: "Sesión principal", avatar: "worker", ticket: "DEMO-43" },
    w3: { name: "DEMO-44 · Migración", zone: "assembly", role: "Sesión principal", avatar: "worker", ticket: "DEMO-44" },
    rev: { name: "Revisar DEMO-42", zone: "qa", role: "dev-review", avatar: "robot" },
    judge: { name: "Criterios de aceptación", zone: "qa", role: "judge", avatar: "robot" },
  };
  const ids = { planner: "station-1", scout: "station-2", b1: "station-3", b2: "station-4", w3: "station-5", rev: "station-6", judge: "station-7" };
  const planTasks = (s1, s2, s3) => [
    { label: "Leer el ticket", status: s1 }, { label: "Diseñar el módulo", status: s2 }, { label: "Repartir el trabajo", status: s3 },
  ];
  const now = Date.now();
  const pr = (number, extra) => [Object.assign({ number, url: "https://github.com/example/factory/pull/" + number, repo: "example/factory" }, extra)];
  const rows = [
    [0, "planner", "thinking", "Leyendo tu mensaje", null, null, null, 0, "", planTasks("doing", "todo", "todo")],
    [1, "scout", "working", "Buscando en el código", "Grep", "useInvoices · src/", null, 5],
    [2, "planner", "working", "Creando archivo", "Write", "docs/diseno-facturas.md", null, 10, "", planTasks("done", "doing", "todo")],
    [3, "scout", "working", "Leyendo", "Read", "src/api/invoices.ts", null, 12],
    [5, "scout", "handoff", "Entregando resultado", null, null, "planner", 20, "Mapa del código listo", null, "mapa-codigo.md"],
    [6, "scout", "completed", "Resultado entregado", null, null, null, 40, "Exploración terminada"],
    [7, "planner", "handoff", "Delegando: API", null, null, "b1", 30, "Diseño listo", planTasks("done", "done", "doing"), "diseño.md"],
    [7.6, "planner", "handoff", "Delegando: formulario", null, null, "b2", 32, "", null, "diseño.md"],
    [8, "b1", "working", "Editando", "Edit", "src/api.ts", null, 10, "", null, null, { prs: pr(7, { state: "draft", ci: "pending", review: "" }) }],
    [8.6, "b2", "working", "Creando archivo", "Write", "src/components/InvoiceForm.tsx", null, 10],
    [9.2, "planner", "handoff", "Delegando: migración", null, null, "w3", 34, "", null, "migracion.spec"],
    [10, "w3", "thinking", "Leyendo tu mensaje", null, null, null, 5],
    [10.5, "planner", "awaiting", "Esperando tu respuesta", null, null, null, 40, "Diseño repartido en tres sesiones: ¿algo más?", planTasks("done", "done", "done"), null, { waitKind: "reply", waitingSince: now - 4 * 60e3 }],
    [12, "w3", "working", "Ejecutando", "Bash", "pnpm drizzle-kit generate", null, 15],
    [13, "b1", "working", "Editando", "Edit", "src/schema/invoice.ts", null, 30],
    [14, "w3", "approval_needed", "Esperando aprobación: Bash", "Bash", "pnpm db:migrate", null, 20, "Permiso pendiente: decide en el panel o en la terminal", null, null, { waitKind: "permission", waitingSince: now - 90e3 }],
    [16, "b2", "working", "Editando", "Edit", "src/hooks/useInvoices.ts", null, 35],
    [18, "w3", "working", "Ejecutando", "Bash", "pnpm db:migrate", null, 30],
    [19, "b1", "handoff", "Delegando: revisión", null, null, "rev", 60, "Endpoints listos para revisión", null, "api.ts"],
    [21, "rev", "working", "Ejecutando", "Bash", "pnpm test src/api", null, 10, "", null, null, { toolSince: now - 3 * 60e3 }],
    [22, "b2", "awaiting", "Esperando tu respuesta", null, null, null, 70, "Formulario listo y PR abierta.", null, null, { waitKind: "reply", waitingSince: now - 12 * 60e3, prs: pr(8, { state: "open", ci: "pass", review: "approved" }) }],
    [24, "w3", "working", "Ejecutando", "Bash", "pnpm test --filter migrations", null, 50, "", null, null, { toolSince: now - 2 * 60e3 }],
    [26, "b1", "awaiting", "Esperando tu respuesta", null, null, null, 20, "¿Abro la PR ya o espero a la revisión?", null, null, { waitKind: "question", waitingSince: now - 6 * 60e3, prs: pr(7, { state: "open", ci: "fail", review: "required" }) }],
    [30, "rev", "handoff", "Entregando resultado", null, null, "judge", 60, "Informe de revisión listo", null, "informe-QA.md"],
    [31, "rev", "completed", "Resultado entregado", null, null, null, 130],
    [32, "judge", "thinking", "Pensando el siguiente paso", null, null, null, 10],
    [34, "judge", "working", "Leyendo", "Read", "acceptance.md", null, 40],
    [36, "judge", "completed", "Resultado entregado", null, null, null, 200, "Criterios 5/5"],
  ];
  return rows.map((r) => {
    const [t, key, state, currentTask, tool, toolDetail, to, xp, message, tasks, packageLabel, extra] = r;
    const ev = Object.assign({ t, agentId: ids[key] }, A[key], { state, currentTask, xp });
    if (tool) ev.tool = tool;
    if (toolDetail) ev.toolDetail = toolDetail;
    if (to) ev.toAgentId = ids[to];
    if (message) ev.message = message;
    if (tasks) ev.tasks = tasks;
    if (packageLabel) ev.packageLabel = packageLabel;
    return Object.assign(ev, extra || {});
  });
}

/* ------------------------------------------------------------ live bridge */

function detectBridge() {
  if (typeof document === "undefined") return null;
  const meta = document.querySelector('meta[name="pixel-factory-bridge"]');
  if (!meta) return null;
  let token = "";
  const m = /(?:^|[#&])t=([A-Za-z0-9_-]{20,128})/.exec(window.location.hash || "");
  try {
    if (m) {
      token = m[1];
      window.sessionStorage.setItem(TOKEN_KEY, token);
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } else {
      token = window.sessionStorage.getItem(TOKEN_KEY) || "";
    }
  } catch (err) {
    console.warn("pixel-factory: sessionStorage unavailable, token kept in memory only", err);
    if (m) token = m[1];
  }
  return { token };
}

async function probeBridge() {
  if (typeof fetch === "undefined") return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  try {
    const res = await fetch(BRIDGE_PROBE_URL, { cache: "no-store", signal: ac.signal });
    if (!res.ok) return false;
    const body = await res.json();
    return Boolean(body && body.app === "pixel-factory");
  } catch (err) {
    console.debug("pixel-factory: no local bridge reachable from this page", err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function streamEvents(token, signal, onOpen, onMessage) {
  const res = await fetch("/events", {
    headers: { "X-Factory-Token": token, Accept: "text/event-stream" }, cache: "no-store", signal,
  });
  if (!res.ok || !res.body) {
    const err = new Error("bridge responded " + res.status);
    err.status = res.status;
    throw err;
  }
  onOpen();
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let cut = buf.indexOf("\n\n");
    while (cut >= 0) {
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      let type = "message";
      const data = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) type = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) {
        let payload = null;
        try {
          payload = JSON.parse(data.join("\n"));
        } catch (err) {
          console.warn("pixel-factory: malformed SSE payload skipped", err);
        }
        if (payload != null) onMessage(type, payload);
      }
      cut = buf.indexOf("\n\n");
    }
    if (buf.length > 4000000) buf = "";
  }
}

async function postCommand(token, body) {
  const res = await fetch("/command", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Factory-Token": token },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  let data = null;
  try {
    data = await res.json();
  } catch (err) {
    console.warn("pixel-factory: command response was not JSON", err);
  }
  if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
  return data;
}

/* ------------------------------------------------------ skill autocomplete */

// Commands the Claude Code CLI handles itself: typed in the terminal they work, sent as an order they are just text.
const CLI_COMMANDS = new Set([
  "add-dir", "agents", "bug", "clear", "compact", "config", "context", "cost", "doctor", "exit", "export", "help", "hooks",
  "ide", "login", "logout", "mcp", "memory", "model", "permissions", "plugin", "plugins", "quit", "reload-plugins", "rename",
  "resume", "rewind", "status", "statusline", "terminal-setup", "usage", "vim",
]);
const SKILLS_TTL_MS = 60000;
const SKILL_SUGGESTIONS = 6;

async function getSkills(token, agentId, signal) {
  const res = await fetch("/skills?agentId=" + encodeURIComponent(agentId), {
    headers: { "X-Factory-Token": token }, cache: "no-store", signal,
  });
  let data = null;
  try {
    data = await res.json();
  } catch (err) {
    console.warn("pixel-factory: skills response was not JSON", err);
  }
  if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
  const list = data && Array.isArray(data.skills) ? data.skills : [];
  return {
    known: !!(data && data.known),
    skills: list
      .filter((x) => x && typeof x.name === "string" && x.name)
      .slice(0, 1000)
      .map((x) => ({ name: clip(x.name, 120), alias: clip(x.alias, 40), desc: clip(x.desc, 160), userOnly: x.userOnly === true })),
  };
}

/* ---------------------------------------------------------- session log */

const TRANSCRIPT_POLL_MS = 1500;
const TRANSCRIPT_KEEP = 400;
const LOG_KINDS = {
  user: { icon: "›", label: "TÚ", color: "#60a5fa", text: "#e2e8f0", bg: "#0f1b2d" },
  assistant: { icon: "◆", label: "CLAUDE", color: "#fbbf24", text: "#e5e7eb", bg: "transparent" },
  tool: { icon: "⚙", label: "", color: "#64748b", text: "#a7f3d0", bg: "transparent" },
  error: { icon: "✗", label: "ERROR", color: "#f87171", text: "#fca5a5", bg: "#2a0f12" },
  order: { icon: "➤", label: "PANEL", color: "#c084fc", text: "#e9d5ff", bg: "#1e1430" },
  bg: { icon: "⏱", label: "", color: "#38bdf8", text: "#bae6fd", bg: "transparent" },
  question: { icon: "❓", label: "", color: "#fde68a", text: "#fde68a", bg: "#241a0b" },
};

async function getTranscript(token, agentId, after, signal) {
  const res = await fetch("/transcript?agentId=" + encodeURIComponent(agentId) + "&after=" + (after || 0), {
    headers: { "X-Factory-Token": token }, cache: "no-store", signal,
  });
  let data = null;
  try {
    data = await res.json();
  } catch (err) {
    console.warn("pixel-factory: transcript response was not JSON", err);
  }
  if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
  const list = data && Array.isArray(data.entries) ? data.entries : [];
  return list
    .filter((e) => e && typeof e.seq === "number" && LOG_KINDS[e.kind] && typeof e.text === "string")
    .map((e) => ({ seq: e.seq, ts: typeof e.ts === "number" ? e.ts : 0, kind: e.kind, text: e.text.slice(0, 4000) }));
}

/* ------------------------------------------------------------ day metrics */

const STATS_POLL_MS = 30000;
const NOTIFY_KEY = "pixel-factory-notify";
// Text size of the bottom panel (HOY, session, controls); the plant and the table keep their own zoom.
const DOCK_SCALE_KEY = "pixel-factory-text-size";
const DOCK_SCALES = [0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6];
const STAT_FIELDS = ["agentMs", "sessions", "turns", "prs", "waitedMs", "responses", "medianMs", "p75Ms", "dismissed"];

/** Today's totals from the bridge (numbers only); { unavailable: true } when it keeps none (demo). */
async function getStats(token, signal) {
  const res = await fetch("/stats", { headers: { "X-Factory-Token": token }, cache: "no-store", signal });
  let data = null;
  try {
    data = await res.json();
  } catch (err) {
    console.warn("pixel-factory: stats response was not JSON", err);
  }
  if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
  if (!data || !data.available) return { unavailable: true };
  const out = {};
  for (const k of STAT_FIELDS) out[k] = typeof data[k] === "number" && Number.isFinite(data[k]) ? Math.max(0, data[k]) : 0;
  return out;
}

/** Without a bridge (replay or cloud), the log is rebuilt from what the events carried. */
function fallbackLog(a) {
  const out = a.history.map((t, i) => ({ seq: i + 1, ts: 0, kind: "tool", text: t }));
  if (a.message) out.push({ seq: out.length + 1, ts: 0, kind: "assistant", text: a.message });
  return out;
}
function hhmmss(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}
function ago(ts) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  return s < 60 ? s + " s" : s < 3600 ? Math.floor(s / 60) + " min" : Math.floor(s / 3600) + " h " + (Math.floor(s / 60) % 60) + " min";
}

/** Prefix matches first (full name or alias), then the part after "plugin:", then anywhere; manual-only last. */
function matchSkills(skills, query, limit) {
  const q = query.toLowerCase();
  const scored = [];
  for (const sk of skills) {
    const n = sk.name.toLowerCase();
    const short = n.includes(":") ? n.slice(n.indexOf(":") + 1) : n;
    const al = sk.alias.toLowerCase();
    let score = -1;
    if (!q) score = 3;
    else if (n.startsWith(q) || (al && al.startsWith(q))) score = 0;
    else if (short.startsWith(q)) score = 1;
    else if (n.includes(q) || (al && al.includes(q))) score = 2;
    if (score >= 0) scored.push([score, sk]);
  }
  scored.sort((a, b) => a[0] - b[0] || Number(a[1].userOnly) - Number(b[1].userOnly) || a[1].name.localeCompare(b[1].name));
  return { total: scored.length, items: scored.slice(0, limit).map((x) => x[1]) };
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (err) {
    console.warn("pixel-factory: clipboard API refused, trying legacy copy", err);
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch (err) {
    console.warn("pixel-factory: legacy copy failed", err);
    return false;
  }
}

/* --------------------------------------------------------------------- UI */

const PANEL = {
  background: "#1c2536", border: "3px solid #0b0d10", boxShadow: "inset 0 0 0 2px #4a5d7e, 0 4px 0 rgba(0,0,0,0.4)",
  borderRadius: 4, color: "#e5e7eb",
};
const SHADOW_TEXT = "2px 2px 0 #000";
const ST = {
  root: {
    fontFamily: MONO, background: "#15171b", color: "#e5e7eb", height: "100vh", minHeight: 600, position: "relative",
    overflow: "hidden", fontSize: 12, display: "flex", flexDirection: "column",
  },
  stage: { position: "relative", flex: "0 0 auto", overflow: "hidden", borderBottom: "3px solid #0b0d10" },
  canvas: { width: "100%", height: "100%", display: "block", imageRendering: "pixelated", touchAction: "none" },
  title: { fontWeight: 900, letterSpacing: 1.5, color: "#f1f5f9", textShadow: SHADOW_TEXT, fontSize: 13, textTransform: "uppercase" },
  pre: {
    margin: 0, padding: 6, background: "#0b0d10", border: "2px solid #000", color: "#a7f3d0", whiteSpace: "pre-wrap",
    wordBreak: "break-word", maxHeight: 120, overflow: "auto", fontSize: 11,
  },
  chip: (bg, fg) => ({
    display: "inline-block", padding: "2px 6px", background: bg, color: fg || "#111", fontWeight: 800,
    border: "2px solid #000", letterSpacing: 1, fontSize: 10,
  }),
};
function btnStyle(color, disabled, big) {
  return {
    background: disabled ? "#3a3f47" : color, color: disabled ? "#7b8390" : "#0b0d10", border: "2px solid #000",
    boxShadow: disabled ? "none" : "inset -3px -3px 0 rgba(0,0,0,0.35), inset 3px 3px 0 rgba(255,255,255,0.3)",
    padding: big ? "8px 10px" : "3px 8px", fontWeight: 900, letterSpacing: 1, fontFamily: MONO, fontSize: 11,
    cursor: disabled ? "not-allowed" : "pointer", textTransform: "uppercase", borderRadius: 3,
  };
}
/** A ticket or PR chip: a link that opens in a new tab when there is a safe URL, plain text otherwise. */
function refLink(key, label, url, color, title) {
  const style = { border: "1px solid " + color, color, padding: "1px 6px", fontWeight: 800, textDecoration: "none", background: "#0b0d10" };
  return url
    ? h("a", { key, href: url, target: "_blank", rel: "noopener noreferrer", title: title + " (se abre en otra pestaña)", style }, label + " ↗")
    : h("span", { key, title, style }, label);
}
function bigBtn(color, active) {
  return {
    width: 56, height: 48, background: color, color: "#fff", border: "3px solid #0b0d10", borderRadius: 4,
    boxShadow: active
      ? "inset 3px 3px 0 rgba(0,0,0,0.35)"
      : "inset -3px -3px 0 rgba(0,0,0,0.35), inset 3px 3px 0 rgba(255,255,255,0.35)",
    fontSize: 22, fontWeight: 900, cursor: "pointer", fontFamily: MONO, textShadow: SHADOW_TEXT, lineHeight: 1,
  };
}
function zoneLabel(id) {
  return (ZONE_BY_ID[id] || ZONE_BY_ID.assembly).label;
}
function instructionFor(a, kind, text, extra) {
  const who = a.name + " (" + a.id + ", " + zoneLabel(a.zone) + ")";
  if (kind === "approve") return "Para " + who + ": aprobado, continúa con «" + (a.currentTask || "la tarea actual") + "».";
  if (kind === "stop") return "Para " + who + ": DETÉN la línea. No ejecutes más herramientas y espera instrucciones.";
  if (kind === "deny") return "Para " + who + ": denegado. No ejecutes esa acción; propón una alternativa.";
  if (kind === "reply") return "Para " + who + ": respuesta a tu pregunta: " + (extra || text || "").trim();
  if (kind === "answer" && extra) {
    const parts = Object.keys(extra).map((q) => "«" + q + "» → " + (Array.isArray(extra[q]) ? extra[q].join(", ") : extra[q]));
    return "Para " + who + ": respuestas a tus preguntas: " + parts.join("; ") + ".";
  }
  return "Para " + who + ": " + (text && text.trim() ? text.trim() : "informa del estado de «" + (a.currentTask || "tu tarea") + "».");
}

function Portrait(props) {
  const { agent } = props;
  const ref = useRef(null);
  const kind = agentKind(agent);
  const { zone, variant, state } = agent;
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = false;
    g.fillStyle = "#2a3550";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "#334063";
    g.fillRect(0, c.height - 18, c.width, 18);
    const spr = charSprite(kind, ZONE_BY_ID[zone], variant, "down", 0, eyeColor(state));
    g.drawImage(spr, 0, 0, spr.width, spr.height, 3, 2, spr.width * 3, spr.height * 3);
  }, [zone, kind, variant, state]);
  return h("canvas", {
    ref, width: 66, height: 88,
    style: { width: 66, height: 88, imageRendering: "pixelated", border: "3px solid #0b0d10", boxShadow: "inset 0 0 0 2px #4a5d7e", flex: "0 0 auto" },
  });
}

function Window(props) {
  const { title, style, children, onMin, onClose } = props;
  return h(
    "div",
    { style: Object.assign({}, PANEL, { display: "flex", flexDirection: "column", overflow: "hidden" }, style) },
    h(
      "div",
      {
        style: {
          display: "flex", alignItems: "center", gap: 6, padding: "5px 8px", background: "#26324a",
          borderBottom: "2px solid #0b0d10",
        },
      },
      h("span", { style: Object.assign({}, ST.title, { flex: 1 }) }, title),
      onMin
        ? h("button", { onClick: onMin, title: "Minimizar", style: Object.assign(btnStyle("#3b82f6"), { color: "#fff", padding: "0 7px" }) }, "−")
        : null,
      onClose
        ? h("button", { onClick: onClose, title: "Cerrar", style: Object.assign(btnStyle("#dc2626"), { color: "#fff", padding: "0 7px" }) }, "×")
        : null,
    ),
    children,
  );
}

export default function PixelFactory() {
  const stageRef = useRef(null);
  const canvasRef = useRef(null);
  const engineRef = useRef(null);
  const tokenRef = useRef("");
  const inputRef = useRef(null);
  const notifyRef = useRef(false);
  const selectRef = useRef(null);
  const keyRef = useRef(null);
  const [, setVersion] = useState(0);
  const [, setClock] = useState(0);
  const [selected, setSelected] = useState(null);
  const [mode, setMode] = useState("replay");
  const [replay, setReplay] = useState({ idx: 0, total: 0, t: 0, playing: false, speed: 1, demo: false });
  const [orderText, setOrderText] = useState("");
  const [skillInfo, setSkillInfo] = useState({ agentId: "", known: false, skills: [], loading: false, error: "" });
  const [acIdx, setAcIdx] = useState(0);
  const [acClosed, setAcClosed] = useState(false);
  const skillCacheRef = useRef(new Map());
  const [qDraft, setQDraft] = useState({ rid: "", picks: {}, other: {} });
  const [renaming, setRenaming] = useState(null);
  const [toast, setToast] = useState(null);
  const [busy, setBusy] = useState(false);
  const [manualCopy, setManualCopy] = useState("");
  const [logTab, setLogTab] = useState("roster");
  const [stageW, setStageW] = useState(1200);
  const [viewH, setViewH] = useState(typeof window !== "undefined" ? window.innerHeight : 900);
  const [trx, setTrx] = useState({ agentId: "", entries: [], error: "" });
  const [view, setView] = useState("plant");
  const [stats, setStats] = useState({ data: null, error: "" });
  const [help, setHelp] = useState(false);
  const [notify, setNotify] = useState(() => {
    try {
      return typeof window !== "undefined" && window.localStorage.getItem(NOTIFY_KEY) === "1" && typeof Notification !== "undefined" && Notification.permission === "granted";
    } catch (err) {
      console.warn("pixel-factory: notification preference unreadable", err);
      return false;
    }
  });
  notifyRef.current = notify;
  const trxLastRef = useRef(0);
  const logBoxRef = useRef(null);
  const logStickRef = useRef(true);
  const dockRef = useRef(null);
  const [dockBox, setDockBox] = useState({ w: 0, h: 0 });
  const [dockScale, setDockScale] = useState(() => {
    try {
      const v = typeof window !== "undefined" ? Number(window.localStorage.getItem(DOCK_SCALE_KEY)) : 1;
      return DOCK_SCALES.indexOf(v) >= 0 ? v : 1;
    } catch (err) {
      console.warn("pixel-factory: text size preference unreadable", err);
      return 1;
    }
  });

  if (!engineRef.current) {
    engineRef.current = createEngine({
      onChange: () => setVersion((v) => (v + 1) % 1e9),
      onReplay: (info) => setReplay(info),
      // A session just started needing the user: tell them if they are looking elsewhere. Name and kind only.
      onAttention: (a) => {
        if (!notifyRef.current || typeof Notification === "undefined" || Notification.permission !== "granted") return;
        if (document.visibilityState === "visible" && document.hasFocus()) return;
        try {
          const kind = a.state === "approval_needed" && !a.waitKind ? "permission" : a.waitKind || "reply";
          const n = new Notification("Fábrica Pixel · te toca", { body: a.name + ": " + (WAIT_KIND[kind] || "respuesta lista"), tag: "pf-" + a.id });
          n.onclick = () => {
            window.focus();
            if (selectRef.current) selectRef.current(a.id);
            n.close();
          };
        } catch (err) {
          console.error("pixel-factory: desktop notice failed", err);
        }
      },
    });
  }
  const engine = engineRef.current;
  useEffect(() => {
    const onResize = () => setViewH(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useEffect(() => {
    const el = dockRef.current;
    if (!el) return undefined;
    const measure = () => setDockBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem(DOCK_SCALE_KEY, String(dockScale));
    } catch (err) {
      console.warn("pixel-factory: text size preference not saved", err);
    }
  }, [dockScale]);
  const isLive = mode === "live" || mode === "reconnecting" || mode === "connecting";
  const canCommand = mode === "live";
  const narrow = stageW < 900;

  useEffect(() => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!canvas || !stage) return undefined;
    engine.attach(canvas);
    engine.resize(stage.clientWidth, stage.clientHeight);
    setStageW(stage.clientWidth);
    let raf = 0;
    const loop = (ts) => {
      engine.tick(ts);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    const ro = new ResizeObserver(() => {
      engine.resize(stage.clientWidth, stage.clientHeight);
      setStageW(Math.round(stage.clientWidth / 25) * 25);
    });
    ro.observe(stage);
    const rel = (e) => {
      const r = canvas.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    const onDown = (e) => {
      const [x, y] = rel(e);
      engine.pointerDown(x, y);
      if (canvas.setPointerCapture) canvas.setPointerCapture(e.pointerId);
    };
    const onMove = (e) => {
      const [x, y] = rel(e);
      canvas.style.cursor = engine.pointerMove(x, y);
    };
    const onUp = (e) => {
      const [x, y] = rel(e);
      const hit = engine.pointerUp(x, y);
      if (hit !== undefined && hit !== null) {
        engine.select(hit);
        setSelected(hit);
      }
    };
    const onLeave = () => engine.pointerLeave();
    const onWheel = (e) => {
      e.preventDefault();
      const S = engine.E.view.S;
      if (e.ctrlKey || e.metaKey) engine.zoomBy(e.deltaY < 0 ? 1 : -1);
      else engine.panBy(((e.deltaX || e.deltaY) * engine.E.dpr) / S, e.deltaX ? (e.deltaY * engine.E.dpr) / S : 0);
    };
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [engine]);

  useEffect(() => {
    let events = prepareReplay(INITIAL_EVENTS);
    let demo = false;
    if (!events.length) {
      events = prepareReplay(buildDemoEvents());
      demo = true;
    }
    engine.loadReplay(events, demo);
    const bridge = detectBridge();
    if (!bridge) {
      engine.play();
      let cancelled = false;
      probeBridge().then((ok) => {
        if (ok && !cancelled) setMode((m) => (m === "replay" ? "bridge-detected" : m));
      });
      return () => {
        cancelled = true;
      };
    }
    if (!bridge.token) {
      setMode("no-token");
      engine.play();
      return undefined;
    }
    tokenRef.current = bridge.token;
    const ac = new AbortController();
    let stopped = false;
    const run = async () => {
      let attempt = 0;
      while (!stopped) {
        setMode(attempt ? "reconnecting" : "connecting");
        try {
          await streamEvents(
            bridge.token,
            ac.signal,
            () => {
              attempt = 0;
              engine.enterLive();
              setMode("live");
            },
            (type, payload) => {
              if (type === "snapshot") engine.applySnapshot(payload);
              else if (type === "event") engine.applyLive(payload);
            },
          );
        } catch (err) {
          if (stopped) return;
          if (err && (err.status === 401 || err.status === 403)) {
            console.error("pixel-factory: bridge rejected the token", err);
            setMode("auth-error");
            return;
          }
          console.warn("pixel-factory: live stream interrupted, retrying", err);
        }
        attempt += 1;
        await new Promise((r) => setTimeout(r, Math.min(10000, 1000 * 2 ** Math.min(attempt, 4))));
      }
    };
    run().catch((err) => console.error("pixel-factory: live loop crashed", err));
    return () => {
      stopped = true;
      ac.abort();
    };
  }, [engine]);

  useEffect(() => {
    const t = setInterval(() => setClock((c) => (c + 1) % 1e9), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  const world = engine.E.world;
  const agent = selected ? world.agents.get(selected) : null;

  // Skill autocomplete: the list comes from the session's own log through the bridge, fetched when "/" is typed.
  const wantsSkills = canCommand && !!selected && orderText.startsWith("/");
  useEffect(() => {
    if (!wantsSkills) return undefined;
    const cached = skillCacheRef.current.get(selected);
    if (cached && Date.now() - cached.at < SKILLS_TTL_MS) {
      setSkillInfo({ agentId: selected, known: cached.known, skills: cached.skills, loading: false, error: "" });
      return undefined;
    }
    const ac = new AbortController();
    setSkillInfo((cur) => ({ ...cur, agentId: selected, loading: true, error: "" }));
    getSkills(tokenRef.current, selected, ac.signal)
      .then((r) => {
        skillCacheRef.current.set(selected, { at: Date.now(), known: r.known, skills: r.skills });
        setSkillInfo({ agentId: selected, known: r.known, skills: r.skills, loading: false, error: "" });
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        console.error("pixel-factory: skills fetch failed", err);
        setSkillInfo({ agentId: selected, known: false, skills: [], loading: false, error: err && err.message ? err.message : "desconocido" });
      });
    return () => ac.abort();
  }, [wantsSkills, selected]);
  // Session log: polled from the bridge only for the selected station and only while the tab is visible.
  useEffect(() => {
    trxLastRef.current = 0;
    logStickRef.current = true;
    setTrx({ agentId: selected || "", entries: [], error: "" });
    if (!canCommand || !selected) return undefined;
    let stopped = false;
    let ctl = null;
    let timer = 0;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible") {
        ctl = new AbortController();
        try {
          const entries = await getTranscript(tokenRef.current, selected, trxLastRef.current, ctl.signal);
          if (stopped) return;
          if (entries.length) trxLastRef.current = entries[entries.length - 1].seq;
          setTrx((cur) =>
            cur.agentId !== selected
              ? cur
              : entries.length || cur.error
                ? { agentId: selected, entries: cur.entries.concat(entries).slice(-TRANSCRIPT_KEEP), error: "" }
                : cur,
          );
        } catch (err) {
          if (stopped || ctl.signal.aborted) return;
          console.error("pixel-factory: transcript fetch failed", err);
          setTrx((cur) => ({ ...cur, error: err && err.message ? err.message : "desconocido" }));
        }
      }
      if (!stopped) timer = setTimeout(tick, TRANSCRIPT_POLL_MS);
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
      if (ctl) ctl.abort();
    };
  }, [canCommand, selected]);
  useEffect(() => {
    const el = logBoxRef.current;
    if (el && logStickRef.current) el.scrollTop = el.scrollHeight;
  }, [trx.entries.length, selected]);
  // Today's metrics: polled every 30 s while the tab is visible.
  useEffect(() => {
    if (!canCommand) return undefined;
    let stopped = false;
    let ctl = null;
    let timer = 0;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible") {
        ctl = new AbortController();
        try {
          const data = await getStats(tokenRef.current, ctl.signal);
          if (!stopped) setStats({ data, error: "" });
        } catch (err) {
          if (stopped || ctl.signal.aborted) return;
          console.error("pixel-factory: stats fetch failed", err);
          setStats((cur) => ({ ...cur, error: err && err.message ? err.message : "desconocido" }));
        }
      }
      if (!stopped) timer = setTimeout(tick, STATS_POLL_MS);
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
      if (ctl) ctl.abort();
    };
  }, [canCommand]);
  useEffect(() => {
    engine.setVisible(view === "plant");
  }, [engine, view]);
  // Shortcuts: one listener for the page's life, calling whatever handler the latest render left in keyRef.
  useEffect(() => {
    const onKey = (e) => {
      if (keyRef.current) keyRef.current(e);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const skillsReady = skillInfo.agentId === selected && !skillInfo.loading && !skillInfo.error;
  const slash = canCommand && !acClosed ? /^\/(\S*)$/.exec(orderText) : null;
  const suggestions = slash && skillsReady ? matchSkills(skillInfo.skills, slash[1], SKILL_SUGGESTIONS) : null;
  const typedCmd = canCommand ? /^\/(\S+)/.exec(orderText.trim()) : null;
  const typedSkill = typedCmd && skillsReady ? skillInfo.skills.find((x) => x.name === typedCmd[1] || x.alias === typedCmd[1]) : null;
  const orderBlock = !typedCmd || !skillsReady
    ? ""
    : typedSkill && typedSkill.userOnly
      ? "/" + typedCmd[1] + " solo se arranca escribiéndola en la terminal de la sesión."
      : !typedSkill && CLI_COMMANDS.has(typedCmd[1].toLowerCase())
        ? "/" + typedCmd[1] + " es un comando de la CLI: escríbelo en la terminal de la sesión."
        : "";
  const pickSkill = useCallback((sk) => {
    if (sk.userOnly) {
      setToast({ ok: false, text: "/" + sk.name + " solo se arranca escribiéndola en la terminal" });
      return;
    }
    setOrderText("/" + sk.name + " ");
    setAcIdx(0);
  }, []);

  const select = useCallback(
    (id) => {
      engine.select(id);
      setSelected(id);
    },
    [engine],
  );
  const closeInspector = useCallback(() => {
    engine.select(null);
    setSelected(null);
  }, [engine]);
  selectRef.current = select;
  const toggleNotify = useCallback(async () => {
    if (notify) {
      setNotify(false);
      try {
        window.localStorage.setItem(NOTIFY_KEY, "0");
      } catch (err) {
        console.warn("pixel-factory: notification preference not saved", err);
      }
      return;
    }
    if (typeof Notification === "undefined") {
      setToast({ ok: false, text: "Este navegador no admite avisos de escritorio" });
      return;
    }
    let perm = Notification.permission;
    if (perm === "default") {
      try {
        perm = await Notification.requestPermission();
      } catch (err) {
        console.error("pixel-factory: notification permission request failed", err);
        perm = "denied";
      }
    }
    if (perm !== "granted") {
      setToast({ ok: false, text: "Avisos bloqueados: permítelos para localhost en el navegador" });
      return;
    }
    setNotify(true);
    try {
      window.localStorage.setItem(NOTIFY_KEY, "1");
    } catch (err) {
      console.warn("pixel-factory: notification preference not saved", err);
    }
    setToast({ ok: true, text: "Te avisaré cuando una sesión te necesite y no estés mirando" });
  }, [notify]);

  const act = useCallback(
    async (kind, extra) => {
      if (!agent) return;
      if (kind === "rename") {
        const name = String(extra || "").trim().slice(0, 40);
        if (!canCommand) {
          engine.applyLive({ agentId: agent.id, name: name || agent.name });
          setRenaming(null);
          setToast({ ok: true, text: "Renombrado solo en esta vista" });
          return;
        }
        setBusy(true);
        try {
          const res = await postCommand(tokenRef.current, { agentId: agent.id, kind: "rename", text: name });
          setRenaming(null);
          setToast({ ok: true, text: (res && res.message) || "Renombrado" });
        } catch (err) {
          console.error("pixel-factory: rename failed", err);
          setToast({ ok: false, text: "Error: " + (err && err.message ? err.message : "desconocido") });
        } finally {
          setBusy(false);
        }
        return;
      }
      if (kind === "dismiss") {
        if (agent.state !== "awaiting" || agent.approval) {
          setToast({ ok: false, text: "Solo se marca como hecha una sesión con la respuesta lista" });
          return;
        }
        if (!canCommand) {
          engine.applyLive({ agentId: agent.id, state: "idle", currentTask: "Revisada", message: "" });
          setToast({ ok: true, text: "Marcada como hecha en esta vista" });
          return;
        }
      }
      if (!canCommand) {
        const text = instructionFor(agent, kind, orderText, extra);
        const ok = await copyText(text);
        if (ok) {
          setManualCopy("");
          setToast({ ok: true, text: "Instrucción copiada al portapapeles" });
        } else {
          setManualCopy(text);
          setToast({ ok: false, text: "No se pudo copiar: selecciona el texto del inspector" });
        }
        return;
      }
      const body = { agentId: agent.id, kind };
      if (kind === "reply") {
        const text = String(extra != null ? extra : orderText).trim().slice(0, 2000);
        if (!agent.approval || agent.approval.kind !== "text_question" || !text) {
          setToast({ ok: false, text: "Escribe o elige una respuesta" });
          return;
        }
        body.requestId = agent.approval.requestId;
        body.inputHash = agent.approval.inputHash;
        body.text = text;
      }
      if (kind === "command") {
        if (!orderText.trim()) {
          setToast({ ok: false, text: "Escribe una orden antes de enviarla" });
          return;
        }
        if (orderBlock) {
          setToast({ ok: false, text: orderBlock });
          return;
        }
        body.text = orderText.trim().slice(0, 2000);
      }
      if (kind === "approve" || kind === "deny") {
        if (!agent.approval) {
          setToast({ ok: false, text: "No hay ninguna aprobación pendiente" });
          return;
        }
        body.requestId = agent.approval.requestId;
        body.inputHash = agent.approval.inputHash;
      }
      if (kind === "answer") {
        if (!agent.approval || agent.approval.kind !== "question" || !extra) {
          setToast({ ok: false, text: "Responde a todas las preguntas antes de enviar" });
          return;
        }
        body.requestId = agent.approval.requestId;
        body.inputHash = agent.approval.inputHash;
        body.answers = extra;
      }
      setBusy(true);
      try {
        const res = await postCommand(tokenRef.current, body);
        if (kind === "command" || (kind === "reply" && extra == null)) setOrderText("");
        setToast({ ok: true, text: (res && res.message) || "Orden registrada" });
      } catch (err) {
        console.error("pixel-factory: command failed", err);
        setToast({ ok: false, text: "Error: " + (err && err.message ? err.message : "desconocido") });
      } finally {
        setBusy(false);
      }
    },
    [agent, canCommand, orderText, orderBlock, engine],
  );

  function skillMenu() {
    const note = (text, color) => h("div", { style: { padding: "5px 7px", color: color || "#94a3b8", fontSize: 10 } }, text);
    let body;
    if (skillInfo.error && skillInfo.agentId === selected) body = note("No se pudo cargar la lista de skills: " + skillInfo.error, "#f87171");
    else if (!skillsReady) body = note("Cargando skills de la sesión…");
    else if (!skillInfo.known) body = note("Esta sesión aún no ha publicado su lista de skills: aparece tras su primer mensaje.");
    else if (!suggestions.items.length) body = note("Ninguna skill de esta sesión coincide con «/" + slash[1] + "».");
    else {
      const cur = Math.min(acIdx, suggestions.items.length - 1);
      body = [
        ...suggestions.items.map((sk, i) =>
          h(
            "div",
            {
              key: sk.name, role: "option", "aria-selected": i === cur,
              onMouseDown: (e) => {
                e.preventDefault();
                pickSkill(sk);
              },
              onMouseEnter: () => setAcIdx(i),
              style: {
                padding: "4px 7px", cursor: sk.userOnly ? "not-allowed" : "pointer", opacity: sk.userOnly ? 0.55 : 1,
                background: i === cur ? "#1e293b" : "transparent", borderLeft: "3px solid " + (i === cur ? "#fbbf24" : "transparent"),
              },
            },
            h(
              "div",
              { style: { display: "flex", gap: 6, alignItems: "baseline", minWidth: 0 } },
              h("span", { style: { color: "#fbbf24", fontFamily: MONO, fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, "/" + sk.name),
              sk.alias ? h("span", { style: { color: "#94a3b8", fontSize: 10, flexShrink: 0 } }, "/" + sk.alias) : null,
              sk.userOnly
                ? h("span", { style: { marginLeft: "auto", flexShrink: 0, color: "#f87171", fontSize: 9, border: "1px solid #f87171", padding: "0 3px" } }, "SOLO TERMINAL")
                : null,
            ),
            sk.desc ? h("div", { style: { color: "#94a3b8", fontSize: 10, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, sk.desc) : null,
          ),
        ),
        suggestions.total > suggestions.items.length
          ? note("+" + (suggestions.total - suggestions.items.length) + " más: sigue escribiendo para filtrar · ↑↓ elegir · Tab/Enter completar · Esc cerrar", "#64748b")
          : note("↑↓ elegir · Tab/Enter completar · Esc cerrar", "#64748b"),
      ];
    }
    return h(
      "div",
      { role: "listbox", style: { background: "#0b0d10", border: "3px solid #0b0d10", boxShadow: "inset 0 0 0 1px #4a5d7e" } },
      body,
    );
  }

  const modeBadge = {
    replay: [replay.demo ? "REPLAY · DEMO" : "REPLAY", "#60a5fa"],
    "bridge-detected": ["REPLAY · BRIDGE DETECTADO", "#a78bfa"],
    connecting: ["CONECTANDO…", "#f59e0b"],
    reconnecting: ["RECONECTANDO…", "#f59e0b"],
    live: ["● LIVE", "#22c55e"],
    "no-token": ["SIN TOKEN", "#ef4444"],
    "auth-error": ["TOKEN RECHAZADO", "#ef4444"],
  }[mode] || ["REPLAY", "#60a5fa"];

  const all = Array.from(world.agents.values());
  const counts = { attention: 0, working: 0, paused: 0 };
  for (const a of all) counts[laneOf(a)] += 1;
  useEffect(() => {
    document.title = (counts.attention ? "(" + counts.attention + ") " : "") + "Fábrica Pixel";
  }, [counts.attention]);
  const roster = queueOrder(all);
  const nowMs = Date.now();
  const oldestWait = roster.reduce((m, a) => (laneOf(a) === "attention" && a.waitingSince && (!m || a.waitingSince < m) ? a.waitingSince : m), 0);
  const banner =
    mode === "bridge-detected"
      ? "Hay un bridge local en marcha. Abre el enlace con token que imprimió local-bridge.mjs para ver la planta en vivo."
      : mode === "no-token"
        ? "Falta el token del bridge: abre la URL completa (con #t=…) que imprimió local-bridge.mjs."
        : mode === "auth-error"
          ? "El bridge rechazó el token (¿se reinició?). Abre la URL nueva que imprimió."
          : null;
  const laneChip = (id) =>
    h(
      "span",
      { key: "c" + id, style: Object.assign({}, ST.chip("#1c2536", LANE_BY_ID[id].color), { border: "2px solid #0b0d10" }) },
      LANE_BY_ID[id].label + " " + counts[id],
    );
  const topRight = h(
    "div",
    { style: { position: "absolute", top: 8, right: 8, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" } },
    h("span", { style: ST.chip(modeBadge[1]) }, modeBadge[0]),
    laneChip("attention"),
    laneChip("working"),
    laneChip("paused"),
    h(
      "span",
      { style: { display: "inline-flex" } },
      h("button", { style: btnStyle(view === "plant" ? "#fbbf24" : "#64748b"), onClick: () => setView("plant"), title: "Vista de planta (v)" }, "PLANTA"),
      h("button", { style: btnStyle(view === "table" ? "#fbbf24" : "#64748b"), onClick: () => setView("table"), title: "Vista de tabla (v)" }, "TABLA"),
    ),
    h(
      "button",
      { style: btnStyle(notify ? "#22c55e" : "#64748b"), onClick: toggleNotify, title: notify ? "Avisos de escritorio activados: pulsa para quitarlos" : "Avisarme cuando una sesión me necesite" },
      notify ? "🔔 AVISOS" : "🔕 AVISOS",
    ),
    view === "plant" ? h("button", { style: btnStyle("#cbd5e1"), onClick: () => engine.zoomBy(-1), title: "Alejar" }, "−") : null,
    view === "plant" ? h("button", { style: btnStyle("#cbd5e1"), onClick: () => engine.zoomBy(1), title: "Acercar" }, "+") : null,
    view === "plant" ? h("button", { style: btnStyle("#cbd5e1"), onClick: () => engine.fit(), title: "Ajustar cámara" }, "AJUSTAR") : null,
    h("button", { style: btnStyle("#cbd5e1"), onClick: () => setHelp((x) => !x), title: "Atajos de teclado (?)" }, "?"),
  );
  const st = stats.data;
  const statRow = (label, value, color) =>
    h(
      "div",
      { key: label, style: { display: "flex", justifyContent: "space-between", gap: 8, padding: "2px 0", borderBottom: "1px dashed #26324a" } },
      h("span", { style: { color: "#94a3b8" } }, label),
      h("span", { style: { color: color || "#e5e7eb", fontWeight: 800, textAlign: "right" } }, value),
    );
  const statsPanel = h(
    "div",
    { style: Object.assign({}, PANEL, { padding: "8px 10px", fontSize: 11 }) },
    h(
      "div",
      { style: { display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 4 } },
      h("span", { style: ST.title }, "HOY"),
      h("span", { style: { color: "#64748b", fontSize: 10 } }, canCommand ? "sesiones de hoy" : ""),
    ),
    statRow(
      "Ahora te esperan",
      counts.attention ? counts.attention + (oldestWait ? " · la más antigua " + humanDur(nowMs - oldestWait) : "") : "nadie",
      counts.attention ? "#facc15" : "#4ade80",
    ),
    statRow("Trabajando solas", String(counts.working), "#38bdf8"),
    !canCommand || (st && st.unavailable)
      ? h(
          "div",
          { key: "nb", style: { color: "#64748b", marginTop: 6, lineHeight: 1.45 } },
          canCommand ? "Modo demo: las métricas del día salen de los logs reales." : "El resto de métricas solo existe con el bridge local.",
        )
      : stats.error && !st
        ? h("div", { key: "er", style: { color: "#f87171", marginTop: 6 } }, "No se pudieron leer las métricas: " + stats.error)
        : !st
          ? h("div", { key: "ld", style: { color: "#64748b", marginTop: 6 } }, "Calculando las métricas del día…")
          : [
              statRow("Trabajo de agentes", humanDur(st.agentMs) + " · " + st.sessions + " sesiones"),
              statRow("Te esperaron", humanDur(st.waitedMs), st.waitedMs > st.agentMs / 2 ? "#fb923c" : "#e5e7eb"),
              statRow("Respuestas", st.responses ? st.responses + " · mediana " + humanDur(st.medianMs) + " · p75 " + humanDur(st.p75Ms) : "0"),
              statRow("Turnos · PRs · hechas", st.turns + " · " + st.prs + " · " + st.dismissed),
            ],
  );
  const logRows = world.log.slice(-40).reverse();
  const questPanel = h(
    "div",
    { style: Object.assign({}, PANEL, { display: "flex", flexDirection: "column", overflow: "hidden", flex: 1, minHeight: narrow ? 160 : 0 }) },
    h(
      "div",
      { style: { display: "flex", alignItems: "center", gap: 4, padding: "5px 8px", background: "#26324a", borderBottom: "2px solid #0b0d10" } },
      h("span", { style: Object.assign({}, ST.title, { flex: 1 }) }, logTab === "log" ? "ACTIVIDAD" : "SESIONES"),
      h("button", { onClick: () => setLogTab("roster"), style: btnStyle(logTab === "roster" ? "#fbbf24" : "#64748b") }, "SESIONES"),
      h("button", { onClick: () => setLogTab("log"), style: btnStyle(logTab === "log" ? "#fbbf24" : "#64748b") }, "ACTIVIDAD"),
    ),
    h(
      "div",
      { style: { flex: 1, minHeight: 0, maxHeight: narrow ? 220 : undefined, overflowY: "auto", padding: "6px 8px", fontSize: 11, lineHeight: 1.55 } },
      logTab === "log"
        ? logRows.length
          ? logRows.map((e) =>
              h(
                "div",
                { key: "l" + e.seq, style: { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } },
                h("span", { style: { color: "#94a3b8" } }, String(e.seq).padStart(3, "0") + ": "),
                h("span", { style: { color: STATE_INFO[e.state] ? STATE_INFO[e.state].color : "#e5e7eb", fontWeight: 800 } }, e.name),
                h("span", { style: { color: "#e5e7eb" } }, " → " + e.text),
              ),
            )
          : h("div", { style: { color: "#64748b" } }, "Sin actividad todavía.")
        : roster.length
          ? roster.map((a) =>
              h(
                "button",
                {
                  key: "r" + a.id,
                  onClick: () => select(a.id),
                  style: {
                    display: "flex", width: "100%", alignItems: "center", gap: 6, textAlign: "left", fontFamily: MONO,
                    fontSize: 11, background: a.id === selected ? "#3a3208" : "#141b29", color: "#e5e7eb",
                    border: "2px solid #0b0d10", borderLeft: "5px solid " + LANE_BY_ID[laneOf(a)].color, padding: "3px 6px",
                    cursor: "pointer", marginBottom: 3,
                  },
                },
                h("span", { style: { width: 8, height: 8, background: STATE_INFO[a.state].color, border: "1px solid #000", flex: "0 0 auto" } }),
                h("span", { style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, a.name),
                a.background && a.background.length ? h("span", { style: { color: "#7dd3fc", fontSize: 9, fontWeight: 800 } }, "⚙" + a.background.length) : null,
                h(
                  "span",
                  { style: { color: laneOf(a) === "attention" ? "#facc15" : STATE_INFO[a.state].color, fontSize: 9, fontWeight: 800, whiteSpace: "nowrap" } },
                  laneOf(a) === "attention" ? waitLine(a, nowMs) : STATE_INFO[a.state].label,
                ),
              ),
            )
          : h("div", { style: { color: "#64748b" } }, "No hay sesiones abiertas."),
    ),
  );
  const placeholder = (text) => h("div", { style: { padding: 14, color: "#64748b", lineHeight: 1.5 } }, text);
  let sessionPanel;
  let controlPanel;
  if (!agent) {
    sessionPanel = h(
      Window,
      { title: "REGISTRO DE SESIÓN", style: { minHeight: narrow ? 200 : 0, minWidth: 0, flex: 1, width: "100%" } },
      placeholder("Elige una sesión (clic, j/k o n) para ver su registro: tus mensajes, lo que responde Claude, cada herramienta y lo que corre en segundo plano."),
    );
    controlPanel = h(
      Window,
      { title: canCommand ? "CONTROL LOCAL" : "CONTROL · MODO NUBE", style: { minHeight: narrow ? 120 : 0, minWidth: 0, flex: 1, width: "100%" } },
      placeholder("Selecciona una sesión para aprobar, responder, marcarla como hecha o enviarle órdenes."),
    );
  } else {
    const zone = ZONE_BY_ID[agent.zone];
    const info = STATE_INFO[agent.state];
    const lane = LANE_BY_ID[laneOf(agent)];
    const ap = agent.approval;
    const remaining = ap && ap.expiresAt ? Math.max(0, Math.ceil((ap.expiresAt - Date.now()) / 1000)) : null;
    const apExpired = ap ? ap.expired || (remaining !== null && remaining <= 0) : true;
    const approveDisabled = busy || (canCommand && (!ap || apExpired || ap.truncated));
    const denyDisabled = busy || (canCommand && (!ap || apExpired));
    const isQuestion = Boolean(ap && ap.kind === "question");
    const isTextQ = Boolean(ap && ap.kind === "text_question");
    const draft = ap && qDraft.rid === ap.requestId ? qDraft : { rid: ap ? ap.requestId : "", picks: {}, other: {} };
    const qDisabled = busy || (canCommand && apExpired);
    const answers = isQuestion ? buildAnswers(ap, draft) : null;
    const answerDisabled = qDisabled || !answers;
    const left = remaining === null ? "" : remaining > 120 ? Math.ceil(remaining / 60) + " min" : remaining + " s";
    const deadline = remaining !== null ? " · " + (apExpired ? "plazo vencido: responde en la terminal" : "quedan " + left) : "";
    // Once a text question stops waiting, the box goes back to sending ordinary orders.
    const replyMode = isTextQ && !(canCommand && apExpired);
    const editDraft = (fn) =>
      setQDraft((d0) => {
        const d = d0.rid === draft.rid ? d0 : { rid: draft.rid, picks: {}, other: {} };
        return fn({ rid: d.rid, picks: Object.assign({}, d.picks), other: Object.assign({}, d.other) });
      });
    const togglePick = (qi, lbl, multi) =>
      editDraft((d) => {
        const cur = d.picks[qi] || [];
        const has = cur.indexOf(lbl) >= 0;
        d.picks[qi] = multi ? (has ? cur.filter((x) => x !== lbl) : cur.concat(lbl)) : has ? [] : [lbl];
        if (!multi) d.other[qi] = "";
        return d;
      });
    const setOther = (qi, text, multi) =>
      editDraft((d) => {
        d.other[qi] = text;
        if (!multi && text) d.picks[qi] = [];
        return d;
      });
    const optionBtn = (key, on, disabled, onClick, children) =>
      h(
        "button",
        {
          key, disabled, onClick,
          style: {
            textAlign: "left", cursor: disabled ? "not-allowed" : "pointer", fontFamily: MONO, fontSize: 11, padding: "5px 7px",
            background: on ? "#1e3a8a" : "#0f172a", color: "#e5e7eb", border: "2px solid " + (on ? "#60a5fa" : "#334155"),
            opacity: disabled ? 0.6 : 1,
          },
        },
        children,
      );
    const questionCard = isQuestion
      ? h(
          "div",
          { style: { border: "2px solid #92400e", background: "#241a0b", padding: 6, display: "flex", flexDirection: "column", gap: 8 } },
          h("div", { style: { color: "#fde68a" } }, "❓ ", h("b", null, ap.questions.length > 1 ? ap.questions.length + " preguntas" : "Pregunta"), deadline),
          ap.questions.map((q, qi) =>
            h(
              "div",
              { key: "q" + qi, style: { display: "flex", flexDirection: "column", gap: 4 } },
              h(
                "div",
                { style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" } },
                q.header ? h("span", { style: ST.chip("#fbbf24") }, q.header) : null,
                q.multiSelect ? h("span", { style: { color: "#94a3b8", fontSize: 10 } }, "varias opciones") : null,
              ),
              h("div", { style: { color: "#f8fafc", fontWeight: 800, lineHeight: 1.35 } }, q.question),
              q.options.map((op) => {
                const on = (draft.picks[qi] || []).indexOf(op.label) >= 0;
                return optionBtn(
                  "o" + op.label,
                  on,
                  qDisabled,
                  () => togglePick(qi, op.label, q.multiSelect),
                  [
                    h("span", { key: "l", style: { fontWeight: 800 } }, (q.multiSelect ? (on ? "☑ " : "☐ ") : on ? "◉ " : "○ ") + op.label),
                    op.description ? h("div", { key: "d", style: { color: "#94a3b8", fontSize: 10, marginTop: 2 } }, op.description) : null,
                  ],
                );
              }),
              h("input", {
                value: draft.other[qi] || "",
                maxLength: 1000,
                disabled: qDisabled,
                placeholder: "Otra respuesta…",
                onChange: (e) => setOther(qi, e.target.value, q.multiSelect),
                style: { background: "#0b0d10", color: "#e5e7eb", border: "2px solid #334155", fontFamily: MONO, fontSize: 11, padding: "5px 7px" },
              }),
            ),
          ),
        )
      : null;
    const textQCard = isTextQ
      ? h(
          "div",
          { style: { border: "2px solid #92400e", background: "#241a0b", padding: 6, display: "flex", flexDirection: "column", gap: 6 } },
          h("div", { style: { color: "#fde68a" } }, "❓ ", h("b", null, "Pregunta en el chat"), deadline),
          h("div", { style: { color: "#f8fafc", whiteSpace: "pre-wrap", maxHeight: 150, overflowY: "auto", lineHeight: 1.4, fontSize: 11 } }, ap.text),
          ap.options.map((o) => optionBtn("t" + o, false, qDisabled, () => act("reply", o), h("span", { style: { fontWeight: 800 } }, "➤ " + o))),
          h("div", { style: { color: "#94a3b8", fontSize: 10 } }, "O escribe tu respuesta abajo y pulsa RESPONDER."),
        )
      : null;
    const permissionCard =
      ap && !isQuestion && !isTextQ
        ? h(
            "div",
            { style: { border: "2px solid #7f1d1d", background: "#2a0f12", padding: 6 } },
            h("div", { style: { color: "#fecaca", marginBottom: 4 } }, "⚠ ", h("b", null, ap.tool || "?"), deadline),
            h("pre", { style: Object.assign({}, ST.pre, { color: "#fde68a", maxHeight: 140 }) }, ap.input || "(sin detalle)"),
            ap.truncated ? h("div", { style: { color: "#fca5a5", marginTop: 4 } }, "Entrada demasiado grande: apruébala en la terminal.") : null,
          )
        : null;

    const nameRow =
      renaming && renaming.id === agent.id
        ? h("input", {
            autoFocus: true,
            value: renaming.text,
            maxLength: 40,
            disabled: busy,
            placeholder: "Nombre (vacío = el de la sesión)",
            onChange: (e) => setRenaming({ id: agent.id, text: e.target.value }),
            onKeyDown: (e) => {
              if (e.key === "Enter") act("rename", renaming.text);
              if (e.key === "Escape") setRenaming(null);
            },
            onBlur: () => setRenaming(null),
            style: {
              width: "100%", boxSizing: "border-box", background: "#0b0d10", color: "#fbbf24", border: "2px solid #fbbf24",
              fontFamily: MONO, fontSize: 13, fontWeight: 900, padding: "3px 6px",
            },
          })
        : h(
            "div",
            { style: { display: "flex", alignItems: "baseline", gap: 6, minWidth: 0 } },
            h("div", { style: { color: "#fbbf24", fontWeight: 900, fontSize: 14, textShadow: SHADOW_TEXT, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, agent.name),
            h(
              "button",
              {
                title: "Renombrar en la fábrica (Enter guarda, Esc cancela)",
                onClick: () => setRenaming({ id: agent.id, text: agent.name }),
                style: { background: "none", border: "none", color: "#94a3b8", cursor: "pointer", fontSize: 13, padding: 0, fontFamily: MONO },
              },
              "✎",
            ),
          );
    const header = h(
      "div",
      { style: { display: "flex", gap: 10, alignItems: "center", padding: "8px 10px", borderBottom: "2px solid #0b0d10" } },
      h(Portrait, { agent }),
      h(
        "div",
        { style: { minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 4 } },
        nameRow,
        h(
          "div",
          { style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", fontSize: 11 } },
          h("span", { style: ST.chip(lane.color) }, lane.label),
          h("span", { style: ST.chip(info.color) }, info.label),
          laneOf(agent) === "working" ? h("span", { style: { color: zone.color, fontWeight: 800 } }, zone.activity) : null,
          h("span", { style: { color: "#94a3b8" } }, "· " + (agent.role || "Sesión")),
        ),
        agent.ticket || (agent.prs && agent.prs.length)
          ? h(
              "div",
              { style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", fontSize: 11 } },
              agent.ticket ? refLink("ticket", "🎫 " + agent.ticket, agent.ticketUrl, "#a78bfa", "Ticket " + agent.ticket) : null,
              (agent.prs || [])
                .slice()
                .reverse()
                .map((p) => {
                  const sum = prSummary(p);
                  return refLink("pr" + p.number, "⑂ " + sum.text, p.url, sum.color, (p.repo ? p.repo + " " : "") + sum.text);
                }),
            )
          : null,
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 11, minWidth: 0 } },
          h("span", { style: { color: "#94a3b8" } }, "Ahora:"),
          h("span", { style: { color: "#fbbf24", fontWeight: 800, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, plateLine(agent, nowMs)),
          laneOf(agent) === "attention" && agent.state !== "awaiting" && agent.waitingSince
            ? h("span", { style: { marginLeft: "auto", color: "#facc15", fontWeight: 800, flexShrink: 0 } }, "esperando " + humanDur(nowMs - agent.waitingSince))
            : null,
        ),
      ),
    );
    const bgList = agent.background || [];
    const bgStrip = bgList.length
      ? h(
          "div",
          { style: { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", padding: "5px 10px", borderBottom: "2px solid #0b0d10", background: "#0c1824" } },
          h("span", { style: { color: "#38bdf8", fontWeight: 900, fontSize: 10, letterSpacing: 1 } }, "⚙ SEGUNDO PLANO"),
          bgList.map((b, i) =>
            h(
              "span",
              { key: "b" + i, style: { border: "1px solid #0369a1", color: "#bae6fd", padding: "1px 6px", fontSize: 11, background: "#082f49" } },
              b.label + (b.kind ? " · " + b.kind : "") + (b.since ? " · " + ago(b.since) : ""),
            ),
          ),
        )
      : null;
    const tasks = agent.tasks || [];
    const taskStrip = tasks.length
      ? h(
          "div",
          { style: { display: "flex", gap: 5, flexWrap: "wrap", padding: "5px 10px", borderBottom: "2px solid #0b0d10", maxHeight: 64, overflowY: "auto" } },
          h("span", { style: { color: "#94a3b8", fontWeight: 900, fontSize: 10, letterSpacing: 1 } }, "TAREAS"),
          tasks.map((t, i) => {
            const st = TASK_STATUS[t.status] || TASK_STATUS.todo;
            return h(
              "span",
              { key: "t" + i, style: { color: t.status === "done" ? "#9ca3af" : "#e5e7eb", fontSize: 11, border: "1px solid #334155", padding: "0 5px" } },
              h("span", { style: { color: st.color } }, st.mark + " "),
              t.label,
            );
          }),
        )
      : null;
    const entries = canCommand ? (trx.agentId === agent.id ? trx.entries : []) : fallbackLog(agent);
    const logBox = h(
      "div",
      {
        ref: logBoxRef,
        onScroll: (e) => {
          const el = e.currentTarget;
          logStickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        },
        style: { flex: 1, minHeight: narrow ? 220 : 0, overflowY: "auto", padding: "6px 10px", fontSize: 12, lineHeight: 1.45 },
      },
      canCommand && trx.error && trx.agentId === agent.id
        ? h("div", { style: { color: "#f87171", marginBottom: 6 } }, "No se pudo leer el registro: " + trx.error)
        : null,
      entries.length
        ? entries.map((e) => {
            const k = LOG_KINDS[e.kind];
            return h(
              "div",
              {
                key: "e" + e.seq,
                style: {
                  display: "flex", gap: 8, padding: e.kind === "tool" || e.kind === "bg" ? "1px 4px" : "5px 6px", margin: "2px 0",
                  background: k.bg, borderLeft: "3px solid " + (e.kind === "tool" ? "transparent" : k.color),
                },
              },
              h("span", { style: { color: "#475569", fontSize: 10, flexShrink: 0, paddingTop: 1, width: 52 } }, hhmmss(e.ts)),
              h("span", { style: { color: k.color, fontWeight: 900, flexShrink: 0, width: 14, textAlign: "center" } }, k.icon),
              h(
                "div",
                { style: { minWidth: 0, flex: 1 } },
                k.label ? h("div", { style: { color: k.color, fontWeight: 900, fontSize: 10, letterSpacing: 1 } }, k.label) : null,
                h(
                  "div",
                  {
                    style: {
                      color: k.text, whiteSpace: "pre-wrap", wordBreak: "break-word",
                      fontSize: e.kind === "tool" || e.kind === "bg" ? 11 : 12,
                    },
                  },
                  e.text,
                ),
              ),
            );
          })
        : h("div", { style: { color: "#64748b" } }, canCommand ? "Cargando el registro de la sesión…" : "Sin registro en este modo."),
    );
    sessionPanel = h(
      Window,
      { title: "REGISTRO DE SESIÓN", onClose: closeInspector, style: { minHeight: narrow ? 360 : 0, minWidth: 0, flex: 1, width: "100%" } },
      header,
      bgStrip,
      taskStrip,
      logBox,
    );

    const send = () => act(replyMode && canCommand ? "reply" : "command");
    const canDismiss = agent.state === "awaiting" && !ap;
    controlPanel = h(
      Window,
      { title: canCommand ? "CONTROL LOCAL" : "CONTROL · MODO NUBE", style: { minHeight: 0, minWidth: 0, flex: 1, width: "100%" } },
      h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 6, padding: 10, overflowY: "auto", flex: 1, minHeight: 0 } },
        questionCard,
        textQCard,
        permissionCard,
        isQuestion
          ? h(
              "button",
              { style: Object.assign(btnStyle("#22c55e", answerDisabled, true), { fontSize: 13, padding: "10px" }), disabled: answerDisabled, onClick: () => act("answer", answers) },
              canCommand ? "➤ RESPONDER" : "⧉ COPIAR RESPUESTA",
            )
          : null,
        permissionCard
          ? h(
              "button",
              { style: Object.assign(btnStyle("#22c55e", approveDisabled, true), { fontSize: 13, padding: "10px" }), disabled: approveDisabled, onClick: () => act("approve") },
              "✔ APROBAR",
            )
          : null,
        h(
          "div",
          { style: { display: "grid", gridTemplateColumns: permissionCard || canDismiss ? "1fr 1fr" : "1fr", gap: 6 } },
          permissionCard
            ? h("button", { style: btnStyle("#fb923c", denyDisabled, true), disabled: denyDisabled, onClick: () => act("deny") }, "✖ DENEGAR")
            : null,
          canDismiss
            ? h(
                "button",
                { style: btnStyle("#22c55e", busy, true), disabled: busy, onClick: () => act("dismiss"), title: "Ya la he leído: sácala de TE TOCA (e)" },
                "✓ HECHO",
              )
            : null,
          h("button", { style: btnStyle("#ef4444", busy, true), disabled: busy, onClick: () => act("stop") }, "⛔ DETENER"),
        ),
        h("div", { style: ST.title }, replyMode ? "TU RESPUESTA" : "COMANDO"),
        h(
          "div",
          { style: { display: "flex", gap: 6 } },
          h("input", {
            ref: inputRef,
            value: orderText,
            maxLength: 2000,
            onChange: (e) => {
              setOrderText(e.target.value);
              setAcIdx(0);
              setAcClosed(false);
            },
            onKeyDown: (e) => {
              const items = suggestions ? suggestions.items : [];
              if (items.length) {
                const cur = Math.min(acIdx, items.length - 1);
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setAcIdx((cur + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
                  return;
                }
                if (e.key === "Tab" || e.key === "Enter") {
                  e.preventDefault();
                  pickSkill(items[cur]);
                  return;
                }
              }
              if (e.key === "Escape" && slash) {
                e.preventDefault();
                setAcClosed(true);
                return;
              }
              if (e.key === "Escape") {
                e.currentTarget.blur();
                return;
              }
              if (e.key === "Enter") send();
            },
            role: "combobox",
            "aria-expanded": !!(suggestions && suggestions.items.length),
            "aria-autocomplete": "list",
            placeholder: replyMode
              ? "Responde a " + agent.name + "…"
              : canCommand
                ? "Orden para " + agent.name + "… («/» para skills)"
                : "Instrucción a copiar…",
            style: {
              flex: 1, minWidth: 0, background: "#0b0d10", color: "#e5e7eb", border: "3px solid #0b0d10",
              boxShadow: "inset 0 0 0 1px #4a5d7e", fontFamily: MONO, fontSize: 12, padding: "6px 8px",
            },
          }),
          h("button", { style: btnStyle(replyMode ? "#22c55e" : "#60a5fa", busy, true), disabled: busy, onClick: send }, replyMode ? "RESPONDER" : canCommand ? "ENVIAR" : "COPIAR"),
        ),
        slash ? skillMenu() : null,
        orderBlock ? h("div", { style: { color: "#f87171", fontSize: 10, lineHeight: 1.45 } }, "⚠ " + orderBlock) : null,
        manualCopy
          ? h("textarea", {
              readOnly: true, value: manualCopy, onFocus: (e) => e.target.select(),
              style: { width: "100%", boxSizing: "border-box", minHeight: 54, background: "#111827", color: "#fde68a", border: "2px dashed #facc15", fontFamily: MONO, fontSize: 11 },
            })
          : null,
        h(
          "div",
          { style: { color: "#64748b", fontSize: 10, lineHeight: 1.45 } },
          replyMode
            ? "Tu respuesta despierta a la sesión en cuanto la envías. Si escribes en la terminal, esta pregunta se cierra."
            : canCommand
              ? "La orden llega a la sesión en su siguiente herramienta o al terminar el turno."
              : "Modo nube: los botones copian la instrucción dirigida a esta sesión.",
        ),
      ),
    );
  }

  // Keyboard: the same queue order as the plant, the table and the session list. Approving a permission stays a click.
  keyRef.current = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    const tag = t && t.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (t && t.isContentEditable)) return;
    const k = e.key;
    if (tag === "BUTTON" && (k === "Enter" || k === " ")) return;
    const ids = roster.map((a) => a.id);
    const move = (d) => {
      if (!ids.length) return;
      const i = ids.indexOf(selected);
      select(ids[i < 0 ? (d > 0 ? 0 : ids.length - 1) : (i + d + ids.length) % ids.length]);
    };
    if (k === "j" || k === "ArrowDown") {
      e.preventDefault();
      move(1);
    } else if (k === "k" || k === "ArrowUp") {
      e.preventDefault();
      move(-1);
    } else if (k === "n") {
      const waiting = roster.filter((a) => laneOf(a) === "attention");
      if (!waiting.length) {
        setToast({ ok: true, text: "Ahora no te espera ninguna sesión" });
        return;
      }
      const i = waiting.findIndex((a) => a.id === selected);
      select(waiting[(i + 1) % waiting.length].id);
    } else if (k === "r" || k === "Enter") {
      if (agent && inputRef.current) {
        e.preventDefault();
        inputRef.current.focus();
      }
    } else if (k === "e") {
      if (agent) act("dismiss");
    } else if (/^[1-9]$/.test(k) && agent && agent.approval) {
      // Digits pick an option of the pending question; sending is still Enter or the button.
      const ap = agent.approval;
      const idx = Number(k) - 1;
      if (ap.kind === "text_question" && ap.options[idx]) {
        e.preventDefault();
        setOrderText(ap.options[idx]);
        if (inputRef.current) inputRef.current.focus();
      } else if (ap.kind === "question" && ap.questions.length === 1 && ap.questions[0].options[idx]) {
        const q = ap.questions[0];
        const label = q.options[idx].label;
        setQDraft((d) => {
          const base = d.rid === ap.requestId ? d : { rid: ap.requestId, picks: {}, other: {} };
          const cur = base.picks[0] || [];
          const has = cur.indexOf(label) >= 0;
          const picked = q.multiSelect ? (has ? cur.filter((x) => x !== label) : cur.concat(label)) : [label];
          return { rid: ap.requestId, picks: Object.assign({}, base.picks, { 0: picked }), other: Object.assign({}, base.other, { 0: "" }) };
        });
      }
    } else if (k === "v") {
      setView((v) => (v === "plant" ? "table" : "plant"));
    } else if (k === "?") {
      setHelp((x) => !x);
    } else if (k === "Escape") {
      if (help) setHelp(false);
      else closeInspector();
    }
  };
  const tdS = { padding: "5px 8px", verticalAlign: "top", borderBottom: "1px solid #1e293b" };
  const thS = {
    textAlign: "left", padding: "5px 8px", color: "#94a3b8", fontSize: 10, letterSpacing: 1, position: "sticky", top: 0,
    background: "#1c2536", borderBottom: "2px solid #0b0d10", whiteSpace: "nowrap",
  };
  const tableView =
    view === "table"
      ? h(
          "div",
          { style: { position: "absolute", inset: 0, paddingTop: 42, overflow: "auto", background: "#11141a" } },
          roster.length
            ? h(
                "table",
                { style: { width: "100%", borderCollapse: "collapse", fontFamily: MONO, fontSize: 12, color: "#e5e7eb" } },
                h(
                  "thead",
                  null,
                  h("tr", null, ...["CARRIL", "SESIÓN", "AHORA", "TIEMPO", "PR", "⚙"].map((t) => h("th", { key: t, style: thS }, t))),
                ),
                h(
                  "tbody",
                  null,
                  roster.map((a) => {
                    const ln = LANE_BY_ID[laneOf(a)];
                    const pr = a.prs && a.prs.length ? a.prs[a.prs.length - 1] : null;
                    const sum = pr ? prSummary(pr) : null;
                    const time =
                      ln.id === "attention" && a.waitingSince
                        ? humanDur(nowMs - a.waitingSince)
                        : a.state === "working" && a.toolSince
                          ? clockDur(nowMs - a.toolSince)
                          : "";
                    return h(
                      "tr",
                      {
                        key: "t" + a.id,
                        onClick: () => select(a.id),
                        style: { cursor: "pointer", background: a.id === selected ? "#3a3208" : "transparent" },
                      },
                      h(
                        "td",
                        { style: Object.assign({}, tdS, { borderLeft: "5px solid " + ln.color, whiteSpace: "nowrap" }) },
                        h("div", { style: { color: ln.color, fontWeight: 900, fontSize: 10 } }, ln.label),
                        h("div", { style: { color: STATE_INFO[a.state].color, fontSize: 10 } }, STATE_INFO[a.state].label),
                      ),
                      h("td", { style: Object.assign({}, tdS, { fontWeight: 800, color: "#fbbf24", maxWidth: 260 }) }, a.name),
                      h("td", { style: Object.assign({}, tdS, { color: "#cbd5e1" }) }, plateLine(a, nowMs)),
                      h("td", { style: Object.assign({}, tdS, { whiteSpace: "nowrap", color: ln.id === "attention" ? "#facc15" : "#94a3b8", fontWeight: 800 }) }, time),
                      h(
                        "td",
                        { style: Object.assign({}, tdS, { whiteSpace: "nowrap" }) },
                        pr ? refLink("tp" + a.id, "⑂ " + sum.text, pr.url, sum.color, (pr.repo ? pr.repo + " " : "") + sum.text) : null,
                      ),
                      h("td", { style: Object.assign({}, tdS, { color: "#7dd3fc", fontWeight: 800 }) }, a.background && a.background.length ? "⚙" + a.background.length : ""),
                    );
                  }),
                ),
              )
            : h("div", { style: { padding: 16, color: "#64748b" } }, "No hay sesiones abiertas."),
        )
      : null;
  const SHORTCUTS = [
    ["j / k  ·  ↓ / ↑", "Siguiente / anterior sesión"],
    ["n", "Siguiente sesión que te espera"],
    ["r  ·  Enter", "Escribir la respuesta u orden"],
    ["1 … 9", "Elegir una opción de la pregunta (Enter envía)"],
    ["e", "HECHO: sacar de TE TOCA una respuesta ya leída"],
    ["v", "Cambiar entre planta y tabla"],
    ["Esc", "Salir de la caja de texto / cerrar la sesión"],
    ["?", "Esta ayuda"],
  ];
  const helpBox = help
    ? h(
        "div",
        {
          onClick: () => setHelp(false),
          style: { position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 20 },
        },
        h(
          "div",
          { onClick: (e) => e.stopPropagation() },
          h(
          Window,
          { title: "ATAJOS DE TECLADO", onClose: () => setHelp(false), style: { width: 460, maxWidth: "92vw" } },
          h(
            "div",
            { style: { padding: 12, display: "grid", gridTemplateColumns: "auto 1fr", gap: "6px 14px", fontSize: 12 } },
            SHORTCUTS.map(([k, d]) => [
              h("span", { key: "k" + k, style: { color: "#fbbf24", fontWeight: 900, whiteSpace: "nowrap" } }, k),
              h("span", { key: "d" + k, style: { color: "#e5e7eb" } }, d),
            ]),
            h(
              "span",
              { key: "note", style: { gridColumn: "1 / -1", color: "#94a3b8", fontSize: 10, marginTop: 6, lineHeight: 1.45 } },
              "Los permisos se aprueban con clic, nunca con una tecla suelta. Los atajos no actúan mientras escribes.",
            ),
          ),
          ),
        ),
      )
    : null;
  const controls = isLive || view === "table"
    ? null
    : h(
        "div",
        { style: { position: "absolute", right: 10, bottom: 10, display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 } },
        h(
          "div",
          { style: { display: "flex", gap: 8 } },
          ...[
            ["▶", "PLAY", "#3b82f6", () => engine.play(), replay.playing],
            ["❚❚", "PAUSA", "#dc2626", () => engine.pause(), !replay.playing],
            ["▶▶", "VEL " + replay.speed + "X", "#3b82f6", () => engine.setSpeed(replay.speed === 1 ? 2 : replay.speed === 2 ? 4 : 1), false],
          ].map(([icon, text, color, fn, pressed]) =>
            h(
              "div",
              { key: text, style: { display: "flex", flexDirection: "column", alignItems: "center", gap: 3 } },
              h("button", { style: bigBtn(color, pressed), onClick: fn, title: text }, icon),
              h("span", { style: { fontWeight: 900, fontSize: 10, letterSpacing: 1, textShadow: SHADOW_TEXT } }, text),
            ),
          ),
        ),
        h(
          "div",
          { style: Object.assign({}, PANEL, { display: "flex", gap: 6, alignItems: "center", padding: "4px 6px" }) },
          h("button", { style: btnStyle("#cbd5e1"), onClick: () => engine.reset(), title: "Reiniciar" }, "⏮"),
          h("button", { style: btnStyle("#cbd5e1", replay.idx >= replay.total), onClick: () => engine.stepOnce(), title: "Paso a paso" }, "⏭ PASO"),
          h("span", { style: { color: "#cbd5e1", fontSize: 10 } }, replay.idx + "/" + replay.total + " · " + Math.max(0, replay.t).toFixed(1) + "s"),
        ),
      );

  // The factory takes the top of the screen at its natural aspect (capped); the panel below gets the rest.
  const stageH = Math.max(narrow ? 200 : 240, engine.fittedHeight(stageW, Math.round(viewH * (narrow ? 0.5 : 0.58))));
  const leftCol = h("div", { key: "left", style: { display: "flex", flexDirection: "column", gap: 8, minHeight: 0, minWidth: 0 } }, statsPanel, questPanel);
  // The bottom panel is laid out at 1/scale of its box and zoomed back up: text grows and the panels keep filling it.
  // Past the minimum grid width it scrolls instead of squeezing the session column.
  const dz = dockScale;
  const dockI = DOCK_SCALES.indexOf(dz);
  const stepDock = (d) => setDockScale(DOCK_SCALES[clamp((dockI < 0 ? DOCK_SCALES.indexOf(1) : dockI) + d, 0, DOCK_SCALES.length - 1)]);
  const textSize = h(
    "div",
    {
      style: {
        display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 6, padding: "3px 8px", background: "#11141a",
        borderBottom: "2px solid #0b0d10", flex: "0 0 auto",
      },
    },
    h("span", { style: { color: "#64748b", fontSize: 10, letterSpacing: 1 } }, "TEXTO DEL PANEL"),
    h("button", { style: btnStyle("#cbd5e1", dockI === 0), disabled: dockI === 0, onClick: () => stepDock(-1), title: "Letra más pequeña" }, "A−"),
    h(
      "button",
      { style: btnStyle(dz === 1 ? "#64748b" : "#fbbf24"), onClick: () => setDockScale(1), title: "Volver al tamaño normal" },
      Math.round(dz * 100) + " %",
    ),
    h(
      "button",
      { style: btnStyle("#cbd5e1", dockI === DOCK_SCALES.length - 1), disabled: dockI === DOCK_SCALES.length - 1, onClick: () => stepDock(1), title: "Letra más grande" },
      "A+",
    ),
  );
  const dockInner = h(
    "div",
    {
      style: Object.assign(
        { zoom: dz, boxSizing: "border-box", gap: 8, padding: 8 },
        narrow
          ? { display: "flex", flexDirection: "column", width: dockBox.w ? dockBox.w / dz : "100%" }
          : {
              display: "grid", gridTemplateColumns: "300px minmax(0,1fr) 380px",
              width: dockBox.w ? Math.max(dockBox.w / dz, 900) : "100%", height: dockBox.h ? Math.max(dockBox.h / dz, 280) : "100%",
            },
      ),
    },
    narrow ? [h("div", { key: "s" }, sessionPanel), h("div", { key: "c" }, controlPanel), leftCol] : [leftCol, h("div", { key: "s", style: { display: "flex", minHeight: 0, minWidth: 0 } }, sessionPanel), h("div", { key: "c", style: { display: "flex", minHeight: 0, minWidth: 0 } }, controlPanel)],
  );
  const dock = h("div", { ref: dockRef, style: { flex: 1, minHeight: 0, overflow: "auto" } }, dockInner);

  return h(
    "div",
    { style: ST.root },
    h(
      "div",
      { ref: stageRef, style: Object.assign({}, ST.stage, { height: stageH }) },
      h("canvas", { ref: canvasRef, style: Object.assign({}, ST.canvas, view === "table" ? { visibility: "hidden" } : null) }),
      tableView,
      topRight,
      banner
        ? h("div", { style: Object.assign({}, PANEL, { position: "absolute", top: 44, left: "50%", transform: "translateX(-50%)", padding: "6px 12px", maxWidth: "80%", background: "#312e81" }) }, banner)
        : null,
      toast
        ? h(
            "div",
            {
              style: Object.assign({}, PANEL, {
                position: "absolute", top: banner ? 84 : 44, left: "50%", transform: "translateX(-50%)", padding: "6px 12px",
                background: toast.ok ? "#14532d" : "#7f1d1d", fontWeight: 800, zIndex: 5,
              }),
            },
            toast.text,
          )
        : null,
      controls,
    ),
    textSize,
    dock,
    helpBox,
  );
}
