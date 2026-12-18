#!/usr/bin/env node
/**
 * Pixel Factory local bridge (Node >= 18, no dependencies).
 *
 * - Tails Claude Code session logs (~/.claude/projects) and turns them into factory events.
 * - Serves the prebuilt template at http://localhost:<port> with a live event stream.
 * - Relays operator orders and permission decisions to sessions through scripts/hook.mjs.
 * - `--export` builds a standalone HTML file (events inlined, no network) to share or publish.
 *
 * Security model: loopback only, Host allowlist (DNS rebinding), per-run random token on every
 * non-static route, same-origin JSON-only POSTs (CSRF), a 0700 state dir whose files carry an HMAC,
 * no tool outputs or file contents ever leave the logs, and secrets redacted from commands.
 */
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE_PATH = path.join(SKILL_DIR, "assets", "factory-template.jsx");
const EXAMPLE_PATH = path.join(SKILL_DIR, "assets", "example-events.json");
const VENDOR = {
  "/vendor/react.production.min.js": path.join(SKILL_DIR, "assets", "vendor", "react.production.min.js"),
  "/vendor/react-dom.production.min.js": path.join(SKILL_DIR, "assets", "vendor", "react-dom.production.min.js"),
};
const STATE_DIR = process.env.PIXEL_FACTORY_HOME || path.join(os.homedir(), ".claude", "pixel-factory");
const BRIDGE_FILE = path.join(STATE_DIR, "bridge.json");
const EXCLUDE_FILE = path.join(STATE_DIR, "exclude.json");
const NAMES_FILE = path.join(STATE_DIR, "names.json");
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const ALIAS_KEY_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const MAX_ALIASES = 500;
const INBOX_DIR = path.join(STATE_DIR, "inbox");
const DECISIONS_DIR = path.join(STATE_DIR, "decisions");

const SESSION_RE = /^[A-Za-z0-9-]{8,64}$/;
const SUB_RE = /^[A-Za-z0-9_-]{6,64}$/;
const MAX_BODY = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
const MAX_READ = 8 * 1024 * 1024;
const MAX_LINE = 4 * 1024 * 1024;
/** Quiet time before a working station counts as idle (PIXEL_FACTORY_IDLE_MS, for tests; at least 10 s). */
const IDLE_MS = Math.max(10000, Number(process.env.PIXEL_FACTORY_IDLE_MS) || 2 * 60 * 1000);
/** A tool call without its result keeps the station working (long tests, builds) for at most this long. */
const TOOL_STALE_MS = 30 * 60 * 1000;
/** How often the latest PR of each visible session refreshes its state, CI and review with gh. */
const PR_STATUS_MS = 3 * 60 * 1000;
/** A turn nobody answered counts as waiting for at most this long in the day's metrics (sessions hide after it). */
const OPEN_WAIT_CAP_MS = 60 * 60 * 1000;
/** Upper bound for a text question's wait (the background Stop hook's PIXEL_FACTORY_TEXT_QUESTION_WAIT_MS). */
const TEXT_QUESTION_MAX_MS = 60 * 60 * 1000;
const MAX_CLIENTS = 8;
const ORDERS_PER_MINUTE = 5;

const USAGE = `Pixel Factory · bridge local

Uso:
  node local-bridge.mjs [opciones]
  node local-bridge.mjs --export <eventos.json> --out <fabrica.html> [--include-text]

Opciones:
  --port <n>              Puerto en 127.0.0.1 (por defecto 4321)
  --projects-dir <ruta>   Carpeta de logs de Claude Code (por defecto ~/.claude/projects)
  --project <texto>       Solo proyectos cuya carpeta contenga este texto
  --exclude-project <txt> Excluye proyectos cuya carpeta contenga este texto (repetible; también
                          PIXEL_FACTORY_EXCLUDE_PROJECTS o ~/.claude/pixel-factory/exclude.json)
  --exclude-path <ruta>   Excluye proyectos bajo esta ruta (repetible; también PIXEL_FACTORY_EXCLUDE_PATHS)
  --since-minutes <n>     Sesiones modificadas en los últimos n minutos (por defecto 60)
  --keep-done-minutes <n> Minutos que un subagente terminado sigue en planta (por defecto 15)
  --ticket-url <plantilla> Enlace de cada ticket, con {id} (p. ej. https://linear.app/<workspace>/issue/{id});
                          también PIXEL_FACTORY_TICKET_URL. Sin ella el ticket sale sin enlace
  --no-gh                 No consulta el título de las PRs con gh para encontrar su ticket
  --ttl-hours <n>         Apaga el bridge tras n horas (por defecto 8)
  --demo                  Reproduce assets/example-events.json en bucle (sin leer logs)
  --force                 Arranca aunque bridge.json apunte a otro bridge vivo
  --export <fichero>      Genera un HTML autónomo con esos eventos (sin texto libre)
  --out <fichero>         Destino del HTML de --export
  --include-text          En --export, conserva el campo "message"
  --help                  Muestra esta ayuda
`;

class UsageError extends Error {}
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ------------------------------------------------------------------ helpers */

function clip(v, n) {
  if (v == null) return "";
  const s = typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "";
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
function oneLine(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}
function intArg(v, min, max, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`${name} debe ser un entero entre ${min} y ${max}`);
  return n;
}
function safeJsonParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: err };
  }
}
function hmac(token, parts) {
  return crypto.createHmac("sha256", token).update(parts.join("\n")).digest("hex");
}
function sha256b64(s) {
  return crypto.createHash("sha256").update(s, "utf8").digest("base64");
}
async function statSafe(p) {
  try {
    return await fsp.stat(p);
  } catch (err) {
    if (err.code !== "ENOENT") console.warn(`[pixel-factory] no se pudo leer ${p}: ${err.code || err.message}`);
    return null;
  }
}
function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir} no es un directorio real`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${dir} no pertenece a este usuario`);
  fs.chmodSync(dir, 0o700);
}
function clearDir(dir) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.lstatSync(p);
    if (st.isFile() || st.isSymbolicLink()) fs.unlinkSync(p);
  }
}
function privateDir(p) {
  try {
    const st = fs.lstatSync(p);
    if (!st.isDirectory()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}
function privateFile(p) {
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}
function encodeProjectDir(absPath) {
  const expanded = absPath.startsWith("~/") ? path.join(os.homedir(), absPath.slice(2)) : absPath;
  let resolved = path.resolve(expanded);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Path may not exist yet; keep lexical resolution.
  }
  const encoded = resolved.replace(/[\\/]+$/, "").replace(/[^A-Za-z0-9-]/g, "-");
  return CASE_INSENSITIVE_FS ? encoded.toLowerCase() : encoded;
}
function loadExclusionMatchers(cliPaths, cliProjects) {
  const rawPaths = [];
  const encodedPaths = [];
  const projects = [];
  const addPath = (v) => {
    if (typeof v === "string" && v.trim()) {
      const trimmed = v.trim();
      rawPaths.push(trimmed);
      encodedPaths.push(encodeProjectDir(trimmed));
    }
  };
  const addProject = (v) => {
    if (typeof v === "string" && v.trim()) projects.push(v.trim().toLowerCase());
  };
  if (process.env.PIXEL_FACTORY_EXCLUDE_PATHS) {
    for (const part of process.env.PIXEL_FACTORY_EXCLUDE_PATHS.split(path.delimiter)) addPath(part);
  }
  if (process.env.PIXEL_FACTORY_EXCLUDE_PROJECTS) {
    for (const part of process.env.PIXEL_FACTORY_EXCLUDE_PROJECTS.split(",")) addProject(part);
  }
  if (privateDir(STATE_DIR) && privateFile(EXCLUDE_FILE)) {
    const parsed = safeJsonParse(fs.readFileSync(EXCLUDE_FILE, "utf8"));
    if (parsed.ok) {
      const val = parsed.value;
      if (Array.isArray(val)) {
        for (const p of val) addPath(p);
      } else if (val && typeof val === "object") {
        if (Array.isArray(val.paths)) for (const p of val.paths) addPath(p);
        if (Array.isArray(val.projects)) for (const p of val.projects) addProject(p);
      }
    } else {
      console.warn(`[pixel-factory] ${EXCLUDE_FILE} no es JSON válido; exclusiones ignoradas`);
    }
  } else if (fs.existsSync(EXCLUDE_FILE)) {
    console.warn(`[pixel-factory] ${EXCLUDE_FILE} ignorado: exige directorio 0700 y fichero 0600 del usuario`);
  }
  for (const p of cliPaths) addPath(p);
  for (const p of cliProjects) addProject(p);
  return {
    rawPaths: [...new Set(rawPaths)],
    encodedPaths: [...new Set(encodedPaths)],
    projects: [...new Set(projects)],
  };
}
function isProjectDirExcluded(dirName, exclusions) {
  if (!exclusions) return false;
  const norm = CASE_INSENSITIVE_FS ? dirName.toLowerCase() : dirName;
  for (const enc of exclusions.encodedPaths) {
    if (enc && (norm === enc || norm.startsWith(enc + "-"))) return true;
  }
  const lower = dirName.toLowerCase();
  for (const sub of exclusions.projects) {
    if (lower.includes(sub)) return true;
  }
  return false;
}
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

const REDACTIONS = [
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***"],
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}/g, "***"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "***"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "***"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "***"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, "***"],
  [/([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD)[A-Za-z0-9_]*\s*=\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1***"],
  [/((?:token|secret|password|passwd|api[_-]?key|apikey|authorization)\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1***"],
  [/((?:-H|--header)\s+)("[^"]*"|'[^']*'|\S+)/g, "$1***"],
  [/((?:-u|--user)\s+)\S+/g, "$1***"],
  [/(:\/\/)[^/\s:@]+:[^@\s/]+@/g, "$1***@"],
];
function redact(s) {
  let out = String(s || "");
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/, /\bAKIA[0-9A-Z]{16}\b/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i, /\b(?:password|passwd|secret|api[_-]?key|token)\s*[=:]\s*\S{6,}/i,
  /:\/\/[^/\s:@]+:[^@\s/]+@/,
];

/* ---------------------------------------------------------------- template */

const IMPORT_RE = /^import React, \{([^}]*)\} from "react";[ \t]*$/m;
const EXPORT_RE = /^export default function PixelFactory\(/m;
const PAYLOAD_MARKER = "/*__EVENTS_PAYLOAD__*/ []";

function safeJsonForScript(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}
function buildApp(events) {
  const src = fs.readFileSync(TEMPLATE_PATH, "utf8");
  if (!IMPORT_RE.test(src) || !EXPORT_RE.test(src)) throw new Error("La plantilla no tiene las líneas de import/export esperadas");
  let out = src
    .replace(IMPORT_RE, (_, names) => `const React = window.React;\nconst {${names}} = React;`)
    .replace(EXPORT_RE, "function PixelFactory(");
  if (events) {
    if (out.split(PAYLOAD_MARKER).length !== 2) throw new Error("La plantilla debe contener el marcador de eventos exactamente una vez");
    out = out.replace(PAYLOAD_MARKER, () => safeJsonForScript(events));
  }
  return out + '\nwindow.ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(PixelFactory));\n';
}
function livePage() {
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="pixel-factory-bridge" content="1">
<title>Fábrica Pixel</title>
<style>html,body{margin:0;background:#15171b}</style>
</head>
<body>
<div id="root"></div>
<script src="/vendor/react.production.min.js"></script>
<script src="/vendor/react-dom.production.min.js"></script>
<script type="module" src="/app.js"></script>
</body>
</html>
`;
}
function escapeScriptClose(s) {
  return s.replace(/<\/(script)/gi, "<\\/$1");
}
function standalonePage(events) {
  const scripts = [
    escapeScriptClose(fs.readFileSync(VENDOR["/vendor/react.production.min.js"], "utf8")),
    escapeScriptClose(fs.readFileSync(VENDOR["/vendor/react-dom.production.min.js"], "utf8")),
    escapeScriptClose(buildApp(events)),
  ];
  const hashes = scripts.map((s) => `'sha256-${sha256b64(s)}'`).join(" ");
  const csp = `default-src 'none'; script-src ${hashes}; style-src 'unsafe-inline'; img-src data:; connect-src http://localhost:4321/health; base-uri 'none'; form-action 'none'`;
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Fábrica Pixel · Replay</title>
<style>html,body{margin:0;background:#15171b}</style>
</head>
<body>
<div id="root"></div>
<script>${scripts[0]}</script>
<script>${scripts[1]}</script>
<script type="module">${scripts[2]}</script>
</body>
</html>
`;
}

/* ------------------------------------------------------------------ export */

const EXPORT_FIELDS = [
  "t", "agentId", "name", "zone", "role", "avatar", "state", "currentTask", "tool", "toolDetail", "toAgentId", "toName",
  "packageLabel", "packageRoute", "xp", "xpDelta", "tasks", "background", "removed",
];
function cleanExportValue(key, v) {
  if (typeof v === "string") return v.slice(0, 400);
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "boolean") return v;
  if (key === "background" && Array.isArray(v)) {
    return v
      .slice(0, BG_MAX)
      .filter((b) => b && typeof b === "object")
      .map((b) => ({ label: clip(b.label, 60), kind: clip(b.kind, 20), since: Number.isFinite(b.since) ? b.since : 0 }));
  }
  if (key === "tasks" && Array.isArray(v)) {
    return v
      .slice(0, 30)
      .map((t) => (typeof t === "string" ? { label: t.slice(0, 120) } : t && typeof t === "object" ? { label: clip(t.label ?? t.content ?? t.subject, 120), status: clip(t.status, 20) } : null))
      .filter(Boolean);
  }
  return undefined;
}
function sanitizeExport(events, includeText) {
  const fields = includeText ? [...EXPORT_FIELDS, "message"] : EXPORT_FIELDS;
  const out = [];
  for (const ev of events) {
    if (!ev || typeof ev !== "object" || ev.agentId == null) continue;
    const clean = {};
    for (const f of fields) {
      if (!(f in ev)) continue;
      const v = cleanExportValue(f, ev[f]);
      if (v !== undefined) clean[f] = v;
    }
    out.push(clean);
  }
  return out;
}
function findSecrets(events) {
  const hits = [];
  const visit = (v, where) => {
    if (typeof v === "string") {
      if (SECRET_PATTERNS.some((re) => re.test(v))) hits.push(where);
    } else if (Array.isArray(v)) v.forEach((x, i) => visit(x, `${where}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) visit(x, `${where}.${k}`);
  };
  events.forEach((ev, i) => visit(ev, `eventos[${i}]`));
  return hits;
}
function runExport(o) {
  if (!o.out) throw new UsageError("--export necesita --out <fichero.html>");
  const parsed = safeJsonParse(fs.readFileSync(path.resolve(o.exportFile), "utf8"));
  if (!parsed.ok) throw new UsageError(`El fichero de eventos no es JSON válido: ${parsed.error.message}`);
  if (!Array.isArray(parsed.value)) throw new UsageError("El fichero de eventos debe contener un array JSON");
  const events = sanitizeExport(parsed.value, o.includeText);
  const hits = findSecrets(events);
  if (hits.length) {
    console.error("Export cancelado: hay valores con forma de secreto en:\n  " + hits.slice(0, 20).join("\n  "));
    process.exitCode = 2;
    return;
  }
  const html = standalonePage(events);
  fs.writeFileSync(path.resolve(o.out), html);
  console.log(`HTML autónomo escrito en ${path.resolve(o.out)} (${events.length} eventos${o.includeText ? ", con mensajes" : ", sin texto libre"})`);
}

/* ----------------------------------------------------------------- factory */

function zoneFor(text) {
  const s = String(text || "").toLowerCase();
  if (/(plan|scout|explor|research|investig|arquitect|architect|design|diseñ)/.test(s)) return "planning";
  if (/(review|judge|juez|verif|qa\b|quality|calidad|test|audit|valid|inspec)/.test(s)) return "qa";
  return "assembly";
}
/** How long a main session must keep doing another zone's work before its station moves there. */
const ZONE_HOLD_MS = 30 * 1000;
/** Edits and tests count for this long: the reads around them do not pull the station back to planning. */
const ZONE_WINDOW_MS = 60 * 1000;
const QA_CMD_RE =
  /\b(test|tests|jest|vitest|pytest|playwright|cypress|e2e|mocha|coverage|tsc|typecheck|type-check|lint|eslint|biome|ruff|mypy|pyright|check|checks|format:check)\b/;
const BUILD_CMD_RE =
  /\b(git\s+(commit|push|merge|rebase|cherry-pick|apply|am)|(pnpm|npm|yarn|bun)\s+(install|add|i|ci)|build|codegen|generate|migrate|patch)\b|\bsed\s+-i\b/;
/** A ticket id such as E-1234 from a branch segment ("user/e-1234-fix", "E-1234"); "" when none. */
function ticketFromBranch(branch) {
  for (const seg of String(branch || "").split("/").reverse()) {
    const m = /^([a-z]{1,5})-(\d{1,6})(?:[-_.].*)?$/i.exec(seg);
    if (m) return `${m[1].toUpperCase()}-${m[2]}`;
  }
  return "";
}
/** The ticket a PR title opens with: "[E-1234] fix(...)" or "E-1234: ...". */
function ticketFromTitle(title) {
  const m = /^\s*\[?([A-Z]{1,5}-\d{1,6})\b/.exec(String(title || ""));
  return m ? m[1] : "";
}
const PR_URL_RE = /^https:\/\/[a-z0-9.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d{1,9}$/i;
const CI_FAIL = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const CI_PENDING = new Set(["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"]);
/**
 * `gh pr view --json state,isDraft,reviewDecision,statusCheckRollup` → {state, ci, review}, each from a fixed set.
 * A cancelled check (usually superseded by a newer run) counts neither as a failure nor as pending.
 */
function summarizePr(pr) {
  const st = String(pr.state || "").toUpperCase();
  const state = st === "MERGED" ? "merged" : st === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
  let fail = false;
  let pending = false;
  for (const c of checks) {
    if (!c || typeof c !== "object") continue;
    const conclusion = String(c.conclusion || "").toUpperCase();
    const status = String(c.status || "").toUpperCase();
    const ctxState = String(c.state || "").toUpperCase();
    if (CI_FAIL.has(conclusion) || CI_FAIL.has(ctxState)) fail = true;
    else if ((status && status !== "COMPLETED") || CI_PENDING.has(ctxState)) pending = true;
  }
  const ci = !checks.length ? "none" : fail ? "fail" : pending ? "pending" : "pass";
  const rd = String(pr.reviewDecision || "").toUpperCase();
  const review = rd === "APPROVED" ? "approved" : rd === "CHANGES_REQUESTED" ? "changes" : rd === "REVIEW_REQUIRED" ? "required" : "";
  return { state, ci, review };
}
/** Prefixes the ticket to a display name unless it already starts with it. */
function withTicket(name, ticket) {
  const n = String(name || "");
  if (!ticket || !n || n.toUpperCase().startsWith(ticket.toUpperCase())) return n;
  return `${ticket} · ${n}`;
}
/** Which zone a main session's tool call belongs to; null when it says nothing (the station stays where it is). */
function activityZone(name, input) {
  switch (name) {
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return "assembly";
    case "Bash": {
      const cmd = String(input.command || "").toLowerCase();
      if (QA_CMD_RE.test(cmd)) return "qa";
      return BUILD_CMD_RE.test(cmd) ? "assembly" : null;
    }
    case "Skill":
      return /(review|qa|test|verif|audit|secur|check|lint)/i.test(String(input.skill || "")) ? "qa" : null;
    case "Read":
    case "Grep":
    case "Glob":
    case "LSP":
    case "WebSearch":
    case "WebFetch":
    case "EnterPlanMode":
      return "planning";
    default:
      return null;
  }
}
function relPath(p, cwd) {
  if (typeof p !== "string" || !p) return "";
  let out = p;
  if (cwd && out.startsWith(cwd + "/")) out = out.slice(cwd.length + 1);
  else if (out.startsWith(os.homedir() + "/")) out = "~" + out.slice(os.homedir().length);
  return clip(out, 160);
}
function hostOf(url) {
  try {
    return new URL(String(url)).host;
  } catch (err) {
    return "";
  }
}
/* ---------------------------------------------------------------- skills */

// What the demo offers for autocomplete: invented names, so the demo never shows the user's real skills.
const DEMO_SKILLS = new Map(
  [
    { name: "revisar-pr", alias: "", desc: "Revisa una PR y resume los hallazgos por severidad", userOnly: false },
    { name: "generar-tests", alias: "", desc: "Escribe tests para el módulo indicado", userOnly: false },
    { name: "planos:diagrama", alias: "", desc: "Dibuja el diagrama de un flujo", userOnly: false },
    { name: "publicar", alias: "", desc: "Commit, push y PR. Never call it yourself: only a line that the user types starts it.", userOnly: true },
  ].map((s) => [s.name, s]),
);

const MAX_SKILLS = 1000;
const TRANSCRIPT_MAX = 400;
const BG_MAX = 10;
const BG_STALE_MS = 6 * 3600e3;
// Skills the model sees but whose description reserves them for a line the user types in the terminal.
const USER_ONLY_RE = /never call it yourself|only a line that the user types|solo (?:la|lo) (?:arranca|inicia) (?:una línea|el usuario)/i;
/**
 * Parses a `skill_listing` attachment from a session log into [{name, alias, desc, userOnly}].
 * `names` is authoritative; `content` ("- name (alias): description" per line) only adds the alias and description.
 */
function parseSkillListing(att) {
  const names = Array.isArray(att.names) ? att.names.filter((n) => typeof n === "string" && n && n.length <= 120).slice(0, MAX_SKILLS) : [];
  const known = new Set(names);
  const info = new Map();
  for (const line of String(att.content || "").split("\n")) {
    if (!line.startsWith("- ")) continue;
    const body = line.slice(2);
    let cut = -1;
    let name = "";
    let alias = "";
    // Plugin skills contain ":" ("plugin:skill"), so try every ": " until the prefix is a known name.
    for (let i = body.indexOf(": "); i >= 0; i = body.indexOf(": ", i + 1)) {
      const head = body.slice(0, i);
      const m = /^(.*) \(([^()]+)\)$/.exec(head);
      if (known.has(head)) [name, cut] = [head, i];
      else if (m && known.has(m[1])) [name, alias, cut] = [m[1], m[2], i];
      if (name) break;
    }
    if (!name && known.has(body.trim())) name = body.trim();
    if (!name) continue;
    const desc = cut >= 0 ? body.slice(cut + 2) : "";
    info.set(name, { alias: clip(alias, 40), desc: clip(oneLine(desc), 160), userOnly: USER_ONLY_RE.test(desc) });
  }
  return names.map((name) => ({ name, alias: "", desc: "", userOnly: false, ...info.get(name) }));
}

const SKILL_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/;
/** Reads `description:` from a SKILL.md or command file's frontmatter (first 8 KB only). */
function frontmatterDescription(file) {
  let text;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(8192);
      text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") console.warn(`[pixel-factory] no se pudo leer ${file}: ${err.code || err.message}`);
    return null;
  }
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return "";
  const lines = fm[1].split(/\r?\n/);
  const i = lines.findIndex((l) => /^description:/.test(l));
  if (i < 0) return "";
  let v = lines[i].slice("description:".length).trim();
  if (/^[>|][+-]?$/.test(v)) {
    const more = [];
    for (let k = i + 1; k < lines.length && /^\s+\S/.test(lines[k]); k++) more.push(lines[k].trim());
    v = more.join(" ");
  }
  return v.replace(/^(["'])([\s\S]*)\1$/, "$2");
}
function installedPluginPaths() {
  const parsed = safeJsonParse(readTextSafe(path.join(os.homedir(), ".claude", "plugins", "installed_plugins.json")) || "{}");
  const out = new Map();
  const plugins = parsed.ok && parsed.value && parsed.value.plugins && typeof parsed.value.plugins === "object" ? parsed.value.plugins : {};
  for (const [key, entries] of Object.entries(plugins)) {
    const name = key.split("@")[0];
    for (const e of Array.isArray(entries) ? entries : []) if (e && typeof e.installPath === "string") out.set(name, [...(out.get(name) || []), e.installPath]);
  }
  return out;
}
/** Where a listed skill or command lives on disk, in the order Claude Code gives them precedence. */
function skillFileCandidates(name, cwd, plugins) {
  if (!SKILL_NAME_RE.test(name) || name.includes("..")) return [];
  const [a, b] = name.split(":");
  if (b) return (plugins.get(a) || []).flatMap((root) => [path.join(root, "skills", b, "SKILL.md"), path.join(root, "commands", `${b}.md`)]);
  const roots = [cwd && path.join(cwd, ".claude"), path.join(os.homedir(), ".claude")].filter(Boolean);
  return roots.flatMap((root) => [path.join(root, "skills", a, "SKILL.md"), path.join(root, "commands", `${a}.md`)]);
}
function readTextSafe(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") console.warn(`[pixel-factory] no se pudo leer ${p}: ${err.code || err.message}`);
    return "";
  }
}

// Bash commands whose success ships work out of the factory. Only the label leaves the bridge, never the command.
const SHIP_COMMANDS = [
  { re: /(?:^|[\s;&|(])gh\s+pr\s+create\b/, label: "PR" },
  { re: /(?:^|[\s;&|(])git\s+(?:-[Cc]\s+\S+\s+)*commit\b/, label: "commit" },
];
function shipLabelFor(name, input) {
  if (name !== "Bash" || typeof input.command !== "string") return "";
  const hit = SHIP_COMMANDS.find((c) => c.re.test(input.command));
  return hit ? hit.label : "";
}
function mapTaskStatus(s) {
  const k = String(s || "").toLowerCase();
  if (k === "completed" || k === "done") return "done";
  if (k === "in_progress" || k === "doing") return "doing";
  return "todo";
}
function describeTool(name, input, cwd) {
  const i = input && typeof input === "object" ? input : {};
  const toolLabel = name.startsWith("mcp__") ? clip(name.split("__").slice(1).join(" · "), 60) : clip(name, 60);
  const r = (task, detail, state) => ({ task, detail: clip(detail || "", 160), toolLabel, state: state || "working" });
  switch (name) {
    case "Read":
      return r("Leyendo", relPath(i.file_path, cwd));
    case "Edit":
    case "MultiEdit":
      return r("Editando", relPath(i.file_path, cwd));
    case "Write":
      return r("Creando archivo", relPath(i.file_path, cwd));
    case "NotebookEdit":
      return r("Editando notebook", relPath(i.notebook_path, cwd));
    case "Bash":
      return r("Ejecutando", i.description ? oneLine(i.description) : redact(oneLine(clip(i.command, 400))));
    case "Grep":
      return r("Buscando en el código", `${clip(i.pattern, 80)}${i.path ? " · " + relPath(i.path, cwd) : ""}`);
    case "Glob":
      return r("Buscando archivos", clip(i.pattern, 120));
    case "WebFetch":
      return r("Leyendo web", hostOf(i.url));
    case "WebSearch":
      return r("Buscando en la web", clip(i.query, 120));
    case "Agent":
    case "Task":
      return r("Delegando a un subagente", `${i.subagent_type || "general"} · ${clip(i.description, 80)}`);
    case "Skill":
      return r("Usando skill", clip(i.skill, 80));
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
    case "TaskList":
    case "TaskGet":
      return r("Actualizando tareas", "");
    case "ToolSearch":
      return r("Buscando herramientas", clip(i.query, 80));
    case "AskUserQuestion": {
      const q = Array.isArray(i.questions) && i.questions[0] ? i.questions[0].question : "";
      return r("Te pregunta", oneLine(q), "approval_needed");
    }
    case "ExitPlanMode":
      return r("Plan para aprobar", "", "approval_needed");
    default:
      if (name.startsWith("mcp__")) {
        const parts = name.split("__");
        return r("Usando MCP", `${parts[1] || ""} · ${parts.slice(2).join("__")}`);
      }
      return r(`Usando ${clip(name, 40)}`, "");
  }
}
const SYSTEM_TEXT_RE = /^\s*(<(local-command|command-name|command-message|command-args|system-reminder|task-notification|user-prompt-submit-hook|bash-|local-command-stdout)|\[Request interrupted)/;
function isHumanText(t) {
  return typeof t === "string" && t.trim().length > 0 && !SYSTEM_TEXT_RE.test(t);
}
function contentText(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === "string" ? b.text : "")).join(" ");
  return "";
}

/** Panel aliases survive restarts; demo runs keep them in memory only. */
function loadAliases(demo) {
  const map = new Map();
  if (demo) return map;
  let st;
  try {
    st = fs.lstatSync(NAMES_FILE);
  } catch (err) {
    if (err.code !== "ENOENT") console.warn(`[pixel-factory] no se pudo leer ${NAMES_FILE}: ${err.code || err.message}`);
    return map;
  }
  if (!st.isFile() || (typeof process.getuid === "function" && st.uid !== process.getuid())) {
    console.warn(`[pixel-factory] ${NAMES_FILE} no es un fichero propio: se ignoran los alias`);
    return map;
  }
  const parsed = safeJsonParse(fs.readFileSync(NAMES_FILE, "utf8"));
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
    console.warn(`[pixel-factory] ${NAMES_FILE} no es JSON válido: se ignoran los alias`);
    return map;
  }
  for (const [k, v] of Object.entries(parsed.value).slice(-MAX_ALIASES)) {
    const name = clip(oneLine(v), 40);
    if (ALIAS_KEY_RE.test(k) && name) map.set(k, name);
  }
  return map;
}

function createFactory(o, token) {
  const F = {
    agents: new Map(),
    meta: new Map(),
    ring: [],
    clients: new Set(),
    pending: new Map(),
    rate: new Map(),
    aliases: loadAliases(o.demo),
    seq: 0,
    /** The log line being processed sets the clock (ms); outside the tailer it is wall time. */
    clock: null,
  };
  F.now = () => (Number.isFinite(F.clock) ? F.clock : Date.now());
  // A method, not a field write: the tailer works on a shallow copy of F.
  F.setClock = (t) => {
    F.clock = t;
  };
  /** Set by main(): closes the session's open wait in the day's metrics when the user marks it done. */
  F.onDismiss = () => {};
  F.saveAliases = () => {
    if (o.demo) return;
    while (F.aliases.size > MAX_ALIASES) F.aliases.delete(F.aliases.keys().next().value);
    fs.writeFileSync(NAMES_FILE, JSON.stringify(Object.fromEntries(F.aliases), null, 2), { mode: 0o600 });
    fs.chmodSync(NAMES_FILE, 0o600);
  };

  F.broadcast = (ev) => {
    F.seq += 1;
    ev.seq = F.seq;
    if (!ev.removed) {
      F.ring.push(ev);
      if (F.ring.length > 300) F.ring.shift();
    }
    const payload = `event: event\ndata: ${JSON.stringify(ev)}\n\n`;
    for (const res of F.clients) res.write(payload);
  };
  F.upsert = (id, fields, opts) => {
    const silent = Boolean(opts && opts.silent);
    if (opts && opts.fromLog && F.pendingFor(id)) {
      // The tool_use line can be tailed after its permission request arrived: keep the approval card until it is decided.
      const { state, currentTask, tool, toolDetail, message, ...rest } = fields;
      fields = rest;
    }
    let a = F.agents.get(id);
    if (!a) {
      a = { agentId: id, name: id, zone: "assembly", role: "", avatar: "worker", state: "idle", currentTask: "", tool: "", toolDetail: "", message: "", xp: 0 };
      F.agents.set(id, a);
    }
    if (fields.name != null || fields.ticket !== undefined) {
      // baseName is what the log says; a panel alias, when set, is what everyone sees. Either way the ticket goes first.
      if (fields.name != null) a.baseName = fields.name;
      const ticket = fields.ticket !== undefined ? fields.ticket : a.ticket;
      const base = F.aliases.has(id) ? F.aliases.get(id) : a.baseName != null ? a.baseName : a.name;
      fields = { ...fields, name: withTicket(base, ticket) };
    }
    if (fields.state) {
      // How long, and for what, the station has been waiting for the user: it orders the TE TOCA lane and feeds the
      // day's metrics. F.now() is the log line's time while the tailer reads, so history keeps its real dates.
      const waiting = fields.state === "approval_needed" || fields.state === "awaiting";
      const wasWaiting = a.state === "approval_needed" || a.state === "awaiting";
      if (!waiting) {
        if (a.waitingSince || a.waitKind) fields = { ...fields, waitingSince: 0, waitKind: "" };
      } else {
        const ap = fields.approval || a.approval;
        const kind =
          fields.waitKind ||
          (fields.state === "awaiting"
            ? "reply"
            : ap && (ap.kind === "question" || ap.kind === "text_question")
              ? "question"
              : "permission");
        fields = { ...fields, waitKind: kind, waitingSince: wasWaiting && a.waitingSince ? a.waitingSince : F.now() };
      }
    }
    // Package fields describe a one-off movement on the belt, not the operator's state.
    const { toAgentId, packageLabel, packageRoute, ...persist } = fields;
    Object.assign(a, persist);
    if (persist.state && persist.state !== "approval_needed") delete a.approval;
    const m = F.meta.get(id);
    if (m) m.lastActivity = Date.now();
    if (silent) return;
    const ev = { agentId: id, name: a.name, zone: a.zone, role: a.role, avatar: a.avatar, ...fields };
    if (persist.state && persist.state !== "approval_needed") ev.approval = null;
    F.broadcast(ev);
  };
  F.emitFull = (id) => {
    const a = F.agents.get(id);
    if (a) F.broadcast({ ...a });
  };
  F.remove = (id) => {
    if (!F.agents.has(id)) return;
    F.agents.delete(id);
    F.meta.delete(id);
    F.skills.delete(id);
    F.transcript.delete(id);
    F.lastDelivered.delete(id);
    F.broadcast({ agentId: id, removed: true });
  };
  F.snapshot = () => ({ agents: [...F.agents.values()].map((a) => ({ ...a })), log: F.ring.slice(-30) });
  F.pendingFor = (agentId) => {
    for (const p of F.pending.values()) if (p.agentId === agentId) return p;
    return null;
  };
  /** agentId -> when the hooks last delivered queued orders to it. */
  F.lastDelivered = new Map();
  F.writeDecision = (p, decision, interrupt, extra = "") => {
    const ts = Date.now();
    const mac = hmac(token, [p.requestId, decision, p.inputHash, String(interrupt), extra]);
    const body = JSON.stringify({ requestId: p.requestId, decision, inputHash: p.inputHash, interrupt, extra, ts, mac });
    fs.writeFileSync(path.join(DECISIONS_DIR, `${p.requestId}.json`), body, { flag: "wx", mode: 0o600 });
    F.pending.delete(p.requestId);
  };
  /**
   * agentId -> recent session log entries ({seq, ts, kind, text}). Free text lives only here: it is served by the
   * token-protected /transcript endpoint, never broadcast over SSE, put in the snapshot or exported.
   */
  F.transcript = new Map();
  F.tseq = 0;
  F.log = (agentId, kind, text, ts) => {
    const t = redact(String(text || "")).trim();
    if (!t) return;
    let ring = F.transcript.get(agentId);
    if (!ring) {
      ring = [];
      F.transcript.set(agentId, ring);
    }
    ring.push({ seq: ++F.tseq, ts: Number.isFinite(ts) ? ts : Date.now(), kind, text: t });
    if (ring.length > TRANSCRIPT_MAX) ring.splice(0, ring.length - TRANSCRIPT_MAX);
  };
  /** agentId -> Map(name -> skill). Fed by the session logs; served only to the authenticated page. */
  F.skills = new Map();
  F.applySkillListing = (agentId, att) => {
    const list = parseSkillListing(att);
    const prev = F.skills.get(agentId) || new Map();
    const cur = att.isInitial === false ? prev : new Map();
    for (const sk of list) {
      if (cur.size >= MAX_SKILLS && !cur.has(sk.name)) continue;
      // Claude Code trims descriptions when the listing runs over its budget: keep the last one seen.
      const old = prev.get(sk.name);
      cur.set(sk.name, old && !sk.desc ? { ...sk, desc: old.desc, userOnly: old.userOnly || sk.userOnly } : sk);
    }
    F.skills.set(agentId, cur);
  };
  const descCache = new Map();
  /** Fills the descriptions the listing trimmed from the files on disk; cached per session folder and name. */
  F.withDescriptions = (map, cwd) => {
    let plugins = null;
    return [...map.values()].map((sk) => {
      if (sk.desc) return sk;
      const key = `${cwd || ""}|${sk.name}`;
      if (!descCache.has(key)) {
        plugins = plugins || installedPluginPaths();
        let desc = "";
        for (const file of skillFileCandidates(sk.name, cwd, plugins)) {
          const d = frontmatterDescription(file);
          if (d != null) {
            desc = d;
            break;
          }
        }
        if (descCache.size > 5000) descCache.clear();
        descCache.set(key, { desc: clip(oneLine(desc), 160), userOnly: USER_ONLY_RE.test(desc) });
      }
      const c = descCache.get(key);
      return { ...sk, desc: c.desc, userOnly: sk.userOnly || c.userOnly };
    });
  };
  F.skillsFor = (agentId) => {
    const own = F.skills.get(agentId);
    if (own) return own;
    const m = F.meta.get(agentId);
    return (m && m.parentId && F.skills.get(m.parentId)) || null;
  };
  F.appendInbox = (sessionId, entry) => {
    const mac = hmac(token, [entry.id, sessionId, entry.kind, entry.target, entry.text]);
    const file = path.join(INBOX_DIR, `${sessionId}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ...entry, mac }) + "\n", { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  };
  return F;
}

/* ------------------------------------------------------------------ tailer */

/* ------------------------------------------------------------- day ledger */

const LEDGER_CHUNK = 1024 * 1024;
function startOfDay(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
/** Total length of the union of [start, end] intervals (ms). */
function unionMs(list) {
  const iv = list.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
  let total = 0;
  let cs = -1;
  let ce = -1;
  for (const x of iv) {
    if (x.start > ce) {
      if (ce > cs) total += ce - cs;
      cs = x.start;
      ce = x.end;
    } else if (x.end > ce) ce = x.end;
  }
  if (ce > cs) total += ce - cs;
  return total;
}
function quantile(sorted, q) {
  return sorted.length ? sorted[Math.floor(q * (sorted.length - 1))] : 0;
}
/**
 * Today's totals from every main session log written today, visible in the factory or not: how long the agents worked
 * (a prompt until the end of that turn) and how long they waited for the user (the end of a turn until the next
 * prompt). Reads each file once, then only what was appended; lines from before midnight are not even parsed.
 * Only totals leave this module (GET /stats): no text, names or ids.
 */
function createDayLedger(o) {
  const files = new Map();
  const dismissed = new Map();
  let dayStart = startOfDay(Date.now());
  let dayIso = new Date(dayStart).toISOString();
  let busy = false;
  const newState = () => ({ offset: 0, rest: Buffer.alloc(0), waitStart: 0, turnStart: 0, lastTs: 0, waits: [], work: [], turns: 0, prs: new Set() });
  function onLine(st, line) {
    if (line.length > MAX_LINE) return;
    // ISO strings sort by time: skip lines whose every timestamp is before midnight without parsing them.
    let newest = "";
    for (const m of line.matchAll(/"timestamp":"([0-9T:.\-Z]{20,30})"/g)) if (m[1] > newest) newest = m[1];
    if (!newest || newest < dayIso) return;
    const parsed = safeJsonParse(line);
    const obj = parsed.ok ? parsed.value : null;
    if (!obj || typeof obj !== "object" || obj.isSidechain) return;
    const ts = Date.parse(obj.timestamp);
    if (!Number.isFinite(ts) || ts < dayStart) return;
    st.lastTs = Math.max(st.lastTs, ts);
    if (obj.type === "pr-link" && typeof obj.prUrl === "string") {
      st.prs.add(obj.prUrl);
      return;
    }
    const msg = obj.message;
    if (!msg || typeof msg !== "object") return;
    if (obj.type === "user") {
      if (obj.isMeta || obj.isCompactSummary || (obj.origin && obj.origin.kind && obj.origin.kind !== "human")) return;
      const c = msg.content;
      if (Array.isArray(c) && c.some((b) => b && b.type === "tool_result")) return;
      if (!isHumanText(contentText(c))) return;
      if (st.waitStart) {
        // A wait the user marked done ended there; the next prompt is new work, not a late reply.
        const dis = dismissed.get(st.sessionId);
        if (dis && dis >= st.waitStart && dis <= ts) st.waits.push({ start: st.waitStart, end: dis, answered: false });
        else st.waits.push({ start: st.waitStart, end: ts, answered: true });
      }
      st.waitStart = 0;
      st.turns += 1;
      if (!st.turnStart) st.turnStart = ts;
    } else if (obj.type === "assistant" && msg.stop_reason === "end_turn" && Array.isArray(msg.content) && msg.content.some((b) => b && b.type === "text")) {
      if (st.turnStart) st.work.push({ start: st.turnStart, end: ts });
      st.turnStart = 0;
      if (!st.waitStart) st.waitStart = ts;
    }
  }
  async function readNew(fp, st, size) {
    const fh = await fsp.open(fp, "r");
    try {
      while (st.offset < size) {
        const len = Math.min(LEDGER_CHUNK, size - st.offset);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, st.offset);
        if (!bytesRead) break;
        st.offset += bytesRead;
        let data = st.rest.length ? Buffer.concat([st.rest, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
        let from = 0;
        for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10, from)) {
          if (nl > from) onLine(st, data.toString("utf8", from, nl));
          from = nl + 1;
        }
        st.rest = Buffer.from(data.subarray(from));
        if (st.rest.length > MAX_LINE) st.rest = Buffer.alloc(0);
        data = null;
        await new Promise((r) => setImmediate(r));
      }
    } finally {
      await fh.close();
    }
  }
  async function scan() {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      if (startOfDay(now) !== dayStart) {
        files.clear();
        dismissed.clear();
        dayStart = startOfDay(now);
        dayIso = new Date(dayStart).toISOString();
      }
      let dirs;
      try {
        dirs = await fsp.readdir(o.projectsDir, { withFileTypes: true });
      } catch (err) {
        if (err.code !== "ENOENT") console.warn(`[pixel-factory] métricas: no se puede leer ${o.projectsDir}: ${err.code || err.message}`);
        return;
      }
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        if (o.project && !d.name.toLowerCase().includes(o.project.toLowerCase())) continue;
        if (isProjectDirExcluded(d.name, o.exclusions)) continue;
        const pdir = path.join(o.projectsDir, d.name);
        let entries;
        try {
          entries = await fsp.readdir(pdir, { withFileTypes: true });
        } catch {
          continue; // a project folder removed mid-scan: nothing to count there
        }
        for (const e of entries) {
          if (!e.isFile() || !e.name.endsWith(".jsonl") || !SESSION_RE.test(e.name.slice(0, -6))) continue;
          const fp = path.join(pdir, e.name);
          const fst = await statSafe(fp);
          if (!fst || fst.mtimeMs < dayStart) continue;
          let st = files.get(fp);
          if (!st || fst.size < st.offset) {
            st = { ...newState(), sessionId: e.name.slice(0, -6) };
            files.set(fp, st);
          }
          if (fst.size > st.offset) await readNew(fp, st, fst.size);
        }
      }
    } finally {
      busy = false;
    }
  }
  function stats(now = Date.now()) {
    const day = (x) => ({ start: Math.max(dayStart, x.start), end: Math.min(now, x.end) });
    let agentMs = 0;
    let sessions = 0;
    let turns = 0;
    let dismissedN = 0;
    const prs = new Set();
    const waits = [];
    const replies = [];
    for (const st of files.values()) {
      if (!st.turns && !st.work.length && !st.waitStart) continue;
      sessions += 1;
      turns += st.turns;
      for (const u of st.prs) prs.add(u);
      for (const w of st.work) agentMs += Math.max(0, day(w).end - day(w).start);
      if (st.turnStart) agentMs += Math.max(0, Math.min(now, st.lastTs) - st.turnStart);
      for (const w of st.waits) {
        if (w.answered) replies.push(w.end - w.start);
        else dismissedN += 1;
        waits.push(day({ start: w.start, end: Math.min(w.end, w.start + OPEN_WAIT_CAP_MS) }));
      }
      if (st.waitStart) {
        const dis = dismissed.get(st.sessionId);
        let end = Math.min(now, st.waitStart + OPEN_WAIT_CAP_MS);
        if (dis && dis >= st.waitStart) {
          end = Math.min(end, dis);
          dismissedN += 1;
        }
        waits.push(day({ start: st.waitStart, end }));
      }
    }
    replies.sort((a, b) => a - b);
    return {
      since: dayStart, agentMs, sessions, turns, prs: prs.size, waitedMs: unionMs(waits),
      responses: replies.length, medianMs: quantile(replies, 0.5), p75Ms: quantile(replies, 0.75), dismissed: dismissedN,
    };
  }
  return {
    scan,
    stats,
    dismiss(sessionId, ts) {
      if (SESSION_RE.test(String(sessionId))) dismissed.set(sessionId, ts);
    },
    start() {
      // The first pass can read a few hundred MB on a busy day: let the factory come up first.
      setTimeout(() => scan().catch((err) => console.error("[pixel-factory] fallo calculando métricas:", err)), 2000).unref();
      setInterval(() => scan().catch((err) => console.error("[pixel-factory] fallo calculando métricas:", err)), 60000).unref();
    },
  };
}

function createTailer(o, F) {
  const F0 = F;
  F = { ...F0, upsert: (id, fields, opts) => F0.upsert(id, fields, { ...opts, fromLog: true }) };
  const files = new Map();
  let busy = false;
  let warnedMissing = false;
  const mainId = (sessionId) => `main-${sessionId.slice(0, 8)}`;
  const subAgentId = (subId) => `sub-${subId}`;

  function xpOf(id) {
    const a = F.agents.get(id);
    return a ? a.xp : 0;
  }
  const tsOf = (obj) => {
    const t = Date.parse(obj && obj.timestamp);
    return Number.isFinite(t) ? t : Date.now();
  };
  /** Background work (run_in_background shells, Monitor, background agents) still running for this file. */
  function emitBackground(f, silent) {
    const now = Date.now();
    for (const [k, b] of f.bg) if (now - b.since > BG_STALE_MS) f.bg.delete(k);
    const list = [...f.bg.values()].slice(-BG_MAX).map((b) => ({ label: b.label, kind: b.kind, since: b.since }));
    F.upsert(f.agentId, { background: list }, { silent });
  }
  function endBackground(f, key, status, ts, silent) {
    let id = f.bg.has(key) ? key : null;
    if (!id) for (const [k, b] of f.bg) if (b.taskId && b.taskId === key) id = k;
    if (!id) return false;
    const b = f.bg.get(id);
    f.bg.delete(id);
    const mark = status === "completed" ? "✓ terminó" : status === "killed" ? "■ detenido" : `✗ ${status || "falló"}`;
    F.log(f.agentId, "bg", `${mark}: ${b.label}`, ts);
    emitBackground(f, silent);
    return true;
  }
  function onTaskNotification(f, text, ts, silent) {
    const tag = (name) => {
      const m = new RegExp(`<${name}>([^<]{1,200})</${name}>`).exec(text);
      return m ? m[1].trim() : "";
    };
    const status = tag("status").toLowerCase();
    const toolUseId = tag("tool-use-id");
    if (!(toolUseId && endBackground(f, toolUseId, status, ts, silent))) endBackground(f, tag("task-id"), status, ts, silent);
  }
  /**
   * A main session's zone is what it is doing, and only picks the machine its station draws (the panel lays stations
   * out by whether they need the user): editing → assembly, tests/lint/reviews → qa, reading or waiting → planning.
   * Edits and tests win over the reads around them for ZONE_WINDOW_MS, and the machine only changes once the new zone
   * has held for ZONE_HOLD_MS, so it does not flicker on every tool call.
   */
  function zoneVote(f, zone, ts) {
    if (f.kind !== "main" || !zone) return;
    f.zoneVotes.push({ zone, ts });
    if (f.zoneVotes.length > 200) f.zoneVotes.splice(0, f.zoneVotes.length - 200);
  }
  function dominantZone(f, now) {
    const a = F.agents.get(f.agentId);
    if (!a) return null;
    if (["idle", "awaiting", "completed"].includes(a.state)) return "planning";
    f.zoneVotes = f.zoneVotes.filter((v) => now - v.ts <= ZONE_WINDOW_MS);
    let work = null;
    for (const v of f.zoneVotes) if (v.zone !== "planning") work = v.zone;
    if (work) return work;
    return f.zoneVotes.length ? "planning" : null;
  }
  function settleZone(f, now, silent, immediate) {
    if (f.kind !== "main") return;
    const a = F.agents.get(f.agentId);
    const want = dominantZone(f, now);
    if (!a || !want || want === a.zone) {
      f.zoneCand = null;
      return;
    }
    if (!f.zoneCand || f.zoneCand.zone !== want) f.zoneCand = { zone: want, since: now };
    if (immediate || now - f.zoneCand.since >= ZONE_HOLD_MS) {
      f.zoneCand = null;
      F.upsert(f.agentId, { zone: want }, { silent });
    }
  }
  /**
   * Ticket and PRs of a main session. The ticket comes from the git branch (latest one that names a ticket) or, when
   * no branch did, from the title of its latest PR (looked up with gh). Subagents carry their session's ticket.
   */
  const ticketUrlFor = (t) => (t && o.ticketUrl ? o.ticketUrl.replace("{id}", encodeURIComponent(t)) : "");
  function setTicket(f, ticket, silent) {
    if (!ticket || f.ticket === ticket) return;
    f.ticket = ticket;
    const fields = { ticket, ticketUrl: ticketUrlFor(ticket) };
    for (const g of files.values()) {
      if (g.sessionId === f.sessionId && F.agents.has(g.agentId)) F.upsert(g.agentId, fields, { silent });
    }
  }
  function addPr(f, obj, silent) {
    const url = typeof obj.prUrl === "string" ? obj.prUrl : "";
    const number = Number(obj.prNumber);
    if (!PR_URL_RE.test(url) || !Number.isInteger(number)) return;
    if (f.prs.length && f.prs[f.prs.length - 1].url === url) return;
    f.prs = f.prs.filter((p) => p.url !== url).concat({ number, url, repo: clip(obj.prRepository, 80) }).slice(-5);
    F.upsert(f.agentId, { prs: f.prs.map((p) => ({ ...p })) }, { silent });
    if (!f.branchTicket) lookupPrTicket(f, url);
  }
  const prTickets = new Map();
  let ghQueue = Promise.resolve();
  let ghMissing = false;
  /** `gh pr view <ref> --json <fields>` (one call at a time, 10 s each): the parsed object or null. */
  function ghPrView(ref, cwd, fields = "title,headRefName,url,number") {
    if (!o.gh || ghMissing) return Promise.resolve(null);
    const run = () =>
      new Promise((resolve) => {
        const opts = { timeout: 10000, maxBuffer: 2 * 1024 * 1024, ...(cwd ? { cwd } : {}) };
        execFile("gh", ["pr", "view", String(ref), "--json", fields], opts, (err, stdout) => {
          if (err) {
            if (err.code === "ENOENT") ghMissing = true;
            else console.warn(`[pixel-factory] gh no pudo leer la PR ${ref}: ${oneLine(err.message).slice(0, 120)}`);
            resolve(null);
            return;
          }
          const parsed = safeJsonParse(stdout);
          resolve(parsed.ok && parsed.value && typeof parsed.value === "object" ? parsed.value : null);
        });
      });
    const p = ghQueue.then(run);
    ghQueue = p.then(() => undefined);
    return p;
  }
  /**
   * State, CI and review of each visible session's latest PR, refreshed every PR_STATUS_MS through the same gh queue.
   * Merged and closed PRs are final and are not asked again.
   */
  const prStatus = new Map();
  function refreshPrStatus() {
    if (!o.gh || ghMissing) return;
    const now = Date.now();
    for (const f of files.values()) {
      if (f.kind !== "main" || !f.prs.length) continue;
      const url = f.prs[f.prs.length - 1].url;
      const cached = prStatus.get(url);
      if (cached && (cached.inFlight || cached.final || now - cached.at < PR_STATUS_MS)) {
        if (cached.status) applyPrStatus(f, url, cached.status);
        continue;
      }
      prStatus.set(url, { ...(cached || {}), inFlight: true });
      ghPrView(url, null, "state,isDraft,reviewDecision,statusCheckRollup").then((pr) => {
        const status = pr ? summarizePr(pr) : null;
        const prev = prStatus.get(url) || {};
        prStatus.set(url, { at: Date.now(), status: status || prev.status || null, final: Boolean(status && (status.state === "merged" || status.state === "closed")) });
        if (prStatus.size > 200) prStatus.delete(prStatus.keys().next().value);
        if (status) for (const g of files.values()) if (g.kind === "main") applyPrStatus(g, url, status);
      });
    }
  }
  function applyPrStatus(f, url, status) {
    const pr = f.prs.find((p) => p.url === url);
    if (!pr || (pr.state === status.state && pr.ci === status.ci && pr.review === status.review)) return;
    Object.assign(pr, status);
    F.upsert(f.agentId, { prs: f.prs.map((p) => ({ ...p })) });
  }
  const prTicket = (pr) => (pr ? ticketFromBranch(pr.headRefName) || ticketFromTitle(pr.title) : "");
  /** Only for sessions whose branch never named a ticket: the ticket of their latest PR, cached per PR. */
  function lookupPrTicket(f, url) {
    const apply = (t) => {
      if (t && !f.branchTicket && f.prs.length && f.prs[f.prs.length - 1].url === url) setTicket(f, t, false);
    };
    if (prTickets.has(url)) {
      apply(prTickets.get(url));
      return;
    }
    prTickets.set(url, "");
    ghPrView(url).then((pr) => {
      const t = prTicket(pr);
      prTickets.set(url, t);
      apply(t);
    });
  }
  /**
   * Sessions that review someone else's PR have no pr-link and sit on main, but their name says «PR #21280 …»:
   * look that PR up from the session's folder (gh resolves the repo there) for its link and ticket.
   */
  function lookupTitlePr(f) {
    const m = /\bPR\s*#?\s*(\d{1,7})\b/i.exec(f.title || "");
    if (!m || f.prs.length || f.branchTicket || !f.cwd || f.titlePrTried === m[1]) return;
    f.titlePrTried = m[1];
    ghPrView(m[1], f.cwd).then((pr) => {
      if (!pr || f.prs.length || !PR_URL_RE.test(String(pr.url || "")) || Number(pr.number) !== Number(m[1])) return;
      f.prs = [{ number: Number(pr.number), url: pr.url, repo: clip(pr.url.split("/").slice(3, 5).join("/"), 80) }];
      F.upsert(f.agentId, { prs: f.prs.map((p) => ({ ...p })) });
      if (!f.branchTicket) setTicket(f, prTicket(pr), false);
    });
  }
  /** A pending text question is over once the session moves on (a new prompt in the terminal, a tool call). */
  function cancelTextQuestion(f, silent) {
    if (silent || f.kind !== "main") return;
    const p = F.pendingFor(f.agentId);
    if (!p || p.kind !== "text_question" || f.lineTs < p.createdAt - 1000) return;
    F.writeDecision(p, "cancel", false);
    F.log(f.agentId, "question", "La sesión siguió sin esperar la respuesta del panel");
  }
  /** When the oldest tool call still waiting for its result started (0 when none). */
  function oldestOpenTool(f) {
    let t = 0;
    for (const ts of f.openTools.values()) if (!t || ts < t) t = ts;
    return t;
  }
  /** A tool call is still running (tests, a build): the station is working even if the log has been quiet. */
  function toolRunning(f, now) {
    const t = oldestOpenTool(f);
    return Boolean(t) && now - t < TOOL_STALE_MS;
  }
  function humanPrompt(f, silent) {
    cancelTextQuestion(f, silent);
    f.openTools.clear();
    F.upsert(
      f.agentId,
      { state: "thinking", currentTask: f.kind === "main" ? "Leyendo tu mensaje" : "Leyendo el encargo", tool: "", toolDetail: "", toolSince: 0, message: "" },
      { silent },
    );
  }
  function finishSub(f, silent) {
    if (f.finishedEmitted) return;
    f.finishedEmitted = true;
    const m = F.meta.get(f.agentId);
    if (m) {
      m.finished = true;
      m.finishedAt = Date.now();
    }
    if (!silent && f.parentId && F.agents.has(f.parentId)) {
      F.upsert(f.agentId, { state: "handoff", toAgentId: f.parentId, currentTask: "Entregando resultado", packageLabel: "informe" });
    }
    F.upsert(f.agentId, { state: "completed", currentTask: "Resultado entregado", tool: "", toolDetail: "", xp: xpOf(f.agentId) + 10 }, { silent });
  }
  function onToolUse(f, b, silent) {
    const name = String(b.name || "tool");
    const input = b.input && typeof b.input === "object" ? b.input : {};
    const d = describeTool(name, input, f.cwd);
    const fields = { state: d.state, currentTask: d.task, tool: d.toolLabel, toolDetail: d.detail, message: "", xp: xpOf(f.agentId) + 2 };
    cancelTextQuestion(f, silent);
    zoneVote(f, activityZone(name, input), f.lineTs);
    if (typeof b.id === "string") {
      f.openTools.set(b.id, f.lineTs);
      if (f.openTools.size > 50) f.openTools.delete(f.openTools.keys().next().value);
      fields.toolSince = oldestOpenTool(f);
    }
    if (name === "Bash") {
      const desc = input.description ? `${oneLine(input.description)}\n` : "";
      F.log(f.agentId, "tool", `Bash: ${desc}$ ${clip(String(input.command || ""), 1200)}`, f.lineTs);
    } else {
      F.log(f.agentId, "tool", `${d.toolLabel}${d.detail ? ": " + d.detail : ""}`, f.lineTs);
    }
    if (typeof b.id === "string" && (input.run_in_background === true || name === "Monitor")) {
      const label = clip(oneLine(input.description || input.prompt || name), 60);
      f.pendingBg.set(b.id, { label, kind: name === "Bash" ? "shell" : name === "Agent" || name === "Task" ? "agente" : clip(name.toLowerCase(), 20) });
      if (f.pendingBg.size > 50) f.pendingBg.delete(f.pendingBg.keys().next().value);
    }
    if ((name === "KillShell" || name === "TaskStop") && (input.shell_id || input.task_id)) {
      f.killByToolUse.set(b.id, String(input.shell_id || input.task_id));
    }
    const ship = shipLabelFor(name, input);
    if (ship && typeof b.id === "string") f.shipByToolUse.set(b.id, ship);
    const finished = [];
    if (name === "TodoWrite" && Array.isArray(input.todos)) {
      fields.tasks = input.todos.slice(0, 30).map((t) => ({ label: clip(t && (t.content || t.activeForm), 120), status: mapTaskStatus(t && t.status) }));
      // TodoWrite rewrites the whole list: a task is newly finished when it was listed before and not yet done.
      const before = new Map(f.tasks.map((t) => [t.label, t.status]));
      for (const t of fields.tasks) if (t.status === "done" && before.has(t.label) && before.get(t.label) !== "done") finished.push(t.label);
      f.tasks = fields.tasks.map((t) => ({ ...t }));
    } else if (name === "TaskCreate") {
      const task = { label: clip(oneLine(input.subject || input.prompt || input.description), 120), status: "todo" };
      if (task.label) {
        f.tasks.push(task);
        if (typeof b.id === "string") f.taskByToolUse.set(b.id, task);
        fields.tasks = f.tasks.slice(-30);
      }
    } else if (name === "TaskUpdate") {
      const t = f.taskById.get(String(input.taskId));
      if (t && input.status) {
        if (input.status === "deleted") f.tasks = f.tasks.filter((x) => x !== t);
        else {
          const status = mapTaskStatus(input.status);
          if (status === "done" && t.status !== "done") finished.push(t.label);
          t.status = status;
        }
        fields.tasks = f.tasks.slice(-30);
      }
    }
    F.upsert(f.agentId, fields, { silent });
    if (!silent && finished.length) {
      const label = finished.length === 1 ? clip(finished[0], 24) : `${finished.length} tareas`;
      F.upsert(f.agentId, { packageRoute: "out", packageLabel: label, message: `Tarea completada: ${clip(finished.join(" · "), 120)}` });
    }
  }
  function processLine(f, obj, silent) {
    if (!obj || typeof obj !== "object") return;
    if (typeof obj.cwd === "string" && obj.cwd && f.cwd !== obj.cwd) {
      f.cwd = obj.cwd;
      const meta = F.meta.get(f.agentId);
      if (meta) meta.cwd = obj.cwd;
      if (f.kind === "main") {
        const dir = path.basename(obj.cwd);
        const fields = { role: `Sesión principal · ${clip(dir, 30)}` };
        if (!f.title) fields.name = `${clip(dir, 16)} #${f.sessionId.slice(0, 4)}`;
        F.upsert(f.agentId, fields, { silent: true });
        lookupTitlePr(f);
      }
    }
    // The session name (agent-name, also set by /rename) wins over the automatic ai-title.
    if ((obj.type === "agent-name" || obj.type === "ai-title") && f.kind === "main") {
      const isName = obj.type === "agent-name";
      const title = clip(oneLine(isName ? obj.agentName : obj.aiTitle), 40);
      if (title && (isName || !f.titleFromName) && title !== f.title) {
        if (isName) f.titleFromName = true;
        f.title = title;
        F.upsert(f.agentId, { name: title }, { silent });
        lookupTitlePr(f);
      }
      return;
    }
    f.lineTs = tsOf(obj);
    F.setClock(f.lineTs);
    if (f.kind === "main") {
      if (typeof obj.gitBranch === "string" && obj.gitBranch && obj.gitBranch !== f.branch) {
        f.branch = obj.gitBranch;
        const t = ticketFromBranch(obj.gitBranch);
        if (t) {
          f.branchTicket = t;
          setTicket(f, t, silent);
        }
      }
      if (obj.type === "pr-link") {
        addPr(f, obj, silent);
        return;
      }
    }
    if (obj.type === "attachment" && obj.attachment && obj.attachment.type === "skill_listing") {
      F.applySkillListing(f.agentId, obj.attachment);
      return;
    }
    if (obj.isMeta) return;
    const msg = obj.message;
    if (!msg || typeof msg !== "object") return;
    if (obj.type === "user") {
      const c = msg.content;
      if (obj.origin && obj.origin.kind === "task-notification") {
        onTaskNotification(f, contentText(c), f.lineTs, silent);
        return;
      }
      if (typeof c === "string") {
        if (/^\s*<task-notification>/.test(c)) onTaskNotification(f, c, f.lineTs, silent);
        else if (isHumanText(c)) {
          F.log(f.agentId, "user", clip(c, 2000), f.lineTs);
          humanPrompt(f, silent);
        }
        return;
      }
      if (!Array.isArray(c)) return;
      let human = false;
      for (const b of c) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "tool_result") {
          if (f.openTools.delete(b.tool_use_id)) F.upsert(f.agentId, { toolSince: oldestOpenTool(f) }, { silent: true });
          const task = f.taskByToolUse.get(b.tool_use_id);
          if (task) {
            const m = /#(\d+)/.exec(contentText(b.content));
            if (m) f.taskById.set(m[1], task);
            f.taskByToolUse.delete(b.tool_use_id);
          }
          const ship = f.shipByToolUse.get(b.tool_use_id);
          if (ship) f.shipByToolUse.delete(b.tool_use_id);
          const bgStart = f.pendingBg.get(b.tool_use_id);
          if (bgStart) f.pendingBg.delete(b.tool_use_id);
          const killed = f.killByToolUse.get(b.tool_use_id);
          if (killed) f.killByToolUse.delete(b.tool_use_id);
          if (b.is_error) F.log(f.agentId, "error", clip(oneLine(contentText(b.content)), 300), f.lineTs);
          else if (bgStart) {
            const r = obj.toolUseResult && typeof obj.toolUseResult === "object" ? obj.toolUseResult : {};
            const taskId = clip(r.backgroundTaskId || r.taskId || r.agentId || "", 80);
            f.bg.set(b.tool_use_id, { ...bgStart, taskId, since: f.lineTs });
            F.log(f.agentId, "bg", `▶ en segundo plano (${bgStart.kind}): ${bgStart.label}`, f.lineTs);
            emitBackground(f, silent);
          } else if (killed) endBackground(f, killed, "killed", f.lineTs, silent);
          if (b.is_error) F.upsert(f.agentId, { message: "La herramienta devolvió un error" }, { silent });
          else if (ship && !silent) F.upsert(f.agentId, { packageRoute: "out", packageLabel: ship, message: ship === "PR" ? "PR creada" : "Commit creado" });
        } else if (b.type === "text" && isHumanText(b.text)) {
          human = true;
          F.log(f.agentId, "user", clip(b.text, 2000), f.lineTs);
        }
      }
      if (human) humanPrompt(f, silent);
      return;
    }
    if (obj.type === "assistant") {
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      let sawTool = false;
      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string") F.log(f.agentId, "assistant", clip(b.text, 4000), f.lineTs);
        if (b.type === "tool_use") {
          sawTool = true;
          onToolUse(f, b, silent);
        } else if ((b.type === "thinking" || b.type === "redacted_thinking") && !sawTool) {
          F.upsert(f.agentId, { state: "thinking", currentTask: "Pensando el siguiente paso", tool: "", toolDetail: "" }, { silent });
        } else if (b.type === "text" && msg.stop_reason === "end_turn") {
          f.openTools.clear();
          if (f.kind === "sub") {
            F.upsert(f.agentId, { message: clip(oneLine(b.text), 140) }, { silent: true });
            finishSub(f, silent);
          } else {
            F.upsert(
              f.agentId,
              { state: "awaiting", currentTask: "Esperando tu respuesta", tool: "", toolDetail: "", toolSince: 0, message: clip(oneLine(b.text), 140), xp: xpOf(f.agentId) + 10 },
              { silent },
            );
          }
        }
      }
    }
  }
  async function readRange(f, start, end, silent, skipFirst) {
    const len = end - start;
    if (len <= 0) return;
    const fh = await fsp.open(f.path, "r");
    let buf;
    try {
      buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, start);
    } finally {
      await fh.close();
    }
    let data = f.partialBuf.length ? Buffer.concat([f.partialBuf, buf]) : buf;
    let from = 0;
    if (skipFirst) {
      const nl = data.indexOf(10);
      if (nl < 0) {
        f.partialBuf = Buffer.alloc(0);
        return;
      }
      from = nl + 1;
    }
    const lastNl = data.lastIndexOf(10);
    if (lastNl < from) {
      f.partialBuf = Buffer.from(data.subarray(from));
      if (f.partialBuf.length > MAX_READ) f.partialBuf = Buffer.alloc(0);
      return;
    }
    const text = data.subarray(from, lastNl).toString("utf8");
    f.partialBuf = Buffer.from(data.subarray(lastNl + 1));
    data = null;
    try {
      for (const line of text.split("\n")) {
        if (!line || line.length > MAX_LINE) continue;
        const parsed = safeJsonParse(line);
        if (!parsed.ok) {
          f.badLines += 1;
          continue;
        }
        processLine(f, parsed.value, silent);
      }
    } finally {
      F.setClock(null);
    }
  }
  async function checkMeta(f, silent) {
    if (!f.metaPath) return;
    const st = await statSafe(f.metaPath);
    if (!st || st.mtimeMs === f.metaMtime || st.size > 64 * 1024) return;
    f.metaMtime = st.mtimeMs;
    const parsed = safeJsonParse(await fsp.readFile(f.metaPath, "utf8"));
    if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") return;
    const meta = parsed.value;
    const desc = clip(oneLine(meta.description || meta.agentType || f.subId), 32);
    const type = clip(meta.agentType || "subagente", 40);
    F.upsert(f.agentId, { name: desc, role: type, zone: zoneFor(`${type} ${meta.description || ""}`), avatar: "robot" }, { silent: true });
    if (meta.finished === true) finishSub(f, silent);
  }
  async function track(f, initial) {
    const st = await statSafe(f.path);
    if (!st) return;
    Object.assign(f, {
      offset: st.size, partialBuf: Buffer.alloc(0), cwd: "", tasks: [], taskByToolUse: new Map(), taskById: new Map(), shipByToolUse: new Map(),
      bg: new Map(), pendingBg: new Map(), killByToolUse: new Map(), openTools: new Map(), lineTs: Date.now(), zoneVotes: [], zoneCand: null,
      branch: "", branchTicket: "", ticket: "", prs: [], titlePrTried: "",
      finishedEmitted: false, badLines: 0, mtimeMs: st.mtimeMs, metaMtime: 0, title: "", titleFromName: false,
    });
    files.set(f.path, f);
    if (f.kind === "main") {
      F.meta.set(f.agentId, { kind: "main", sessionId: f.sessionId, subId: null, lastActivity: st.mtimeMs, finished: false });
      F.upsert(f.agentId, { name: `Sesión #${f.sessionId.slice(0, 4)}`, zone: "planning", role: "Sesión principal", avatar: "scientist", state: "idle" }, { silent: true });
    } else {
      F.meta.set(f.agentId, { kind: "sub", sessionId: f.sessionId, subId: f.subId, parentId: f.parentId, lastActivity: st.mtimeMs, finished: false });
      F.upsert(f.agentId, { name: `Subagente ${f.subId.slice(0, 6)}`, zone: "assembly", role: "subagente", avatar: "robot", state: "thinking" }, { silent: true });
      for (const g of files.values()) {
        if (g.kind === "main" && g.sessionId === f.sessionId && g.ticket) {
          F.upsert(f.agentId, { ticket: g.ticket, ticketUrl: ticketUrlFor(g.ticket) }, { silent: true });
        }
      }
      await checkMeta(f, true);
    }
    const start = Math.max(0, st.size - TAIL_BYTES);
    // The full skill listing is written near the start of a session (and after /clear or a resume), usually far
    // before the tail: recover it from the prefix first so the tail's later deltas apply on top.
    if (start > 0) await scanSkillListings(f, start);
    await readRange(f, start, st.size, true, start > 0);
    const m = F.meta.get(f.agentId);
    if (m) m.lastActivity = st.mtimeMs;
    const a = F.agents.get(f.agentId);
    if (a && Date.now() - st.mtimeMs > IDLE_MS && a.state !== "approval_needed" && a.state !== "awaiting" && !toolRunning(f, Date.now())) {
      F.upsert(f.agentId, { state: "idle", currentTask: "En espera", tool: "", toolDetail: "" }, { silent: true });
      if (m) m.lastActivity = st.mtimeMs;
    }
    // The tail is history: place the station where its latest work belongs, without the hold.
    settleZone(f, Date.now(), true, true);
    if (!initial && f.kind === "sub" && F.agents.has(f.parentId) && !f.finishedEmitted) {
      F.emitFull(f.agentId);
      const sub = F.agents.get(f.agentId);
      F.upsert(f.parentId, { state: "handoff", toAgentId: f.agentId, currentTask: `Delegando: ${clip(sub.name, 40)}`, packageLabel: clip(sub.name, 24) });
    } else {
      F.emitFull(f.agentId);
    }
  }
  async function scanSkillListings(f, end) {
    const stream = fs.createReadStream(f.path, { start: 0, end: end - 1, encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (line.length > MAX_LINE || !line.includes('"skill_listing"')) continue;
        const parsed = safeJsonParse(line);
        const att = parsed.ok && parsed.value && parsed.value.attachment;
        if (att && att.type === "skill_listing") F.applySkillListing(f.agentId, att);
      }
    } catch (err) {
      console.warn(`[pixel-factory] no se pudo leer la lista de skills de ${f.sessionId}: ${err.code || err.message}`);
    } finally {
      rl.close();
      stream.destroy();
    }
  }
  function untrackSession(sessionId) {
    for (const [p, f] of files) {
      if (f.sessionId !== sessionId) continue;
      files.delete(p);
      F.remove(f.agentId);
    }
  }
  async function discover(initial) {
    let dirs;
    try {
      dirs = await fsp.readdir(o.projectsDir, { withFileTypes: true });
    } catch (err) {
      if (!warnedMissing) console.warn(`[pixel-factory] no se puede leer ${o.projectsDir}: ${err.code || err.message}`);
      warnedMissing = true;
      return;
    }
    const cutoff = Date.now() - o.sinceMinutes * 60e3;
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      if (o.project && !d.name.toLowerCase().includes(o.project.toLowerCase())) continue;
      if (isProjectDirExcluded(d.name, o.exclusions)) continue;
      const pdir = path.join(o.projectsDir, d.name);
      let entries;
      try {
        entries = await fsp.readdir(pdir, { withFileTypes: true });
      } catch (err) {
        console.warn(`[pixel-factory] no se puede leer ${pdir}: ${err.code || err.message}`);
        continue;
      }
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
        const fp = path.join(pdir, e.name);
        if (files.has(fp)) continue;
        const sessionId = e.name.slice(0, -6);
        if (!SESSION_RE.test(sessionId)) continue;
        const st = await statSafe(fp);
        if (!st || st.mtimeMs < cutoff) continue;
        await track({ path: fp, kind: "main", sessionId, projectDir: pdir, agentId: mainId(sessionId) }, initial);
      }
    }
    for (const f of [...files.values()]) {
      if (f.kind !== "main") continue;
      const sdir = path.join(f.projectDir, f.sessionId, "subagents");
      let names;
      try {
        names = await fsp.readdir(sdir);
      } catch (err) {
        if (err.code !== "ENOENT") console.warn(`[pixel-factory] no se puede leer ${sdir}: ${err.code || err.message}`);
        continue;
      }
      for (const name of names) {
        const m = /^agent-([A-Za-z0-9_-]+)\.jsonl$/.exec(name);
        if (!m || !SUB_RE.test(m[1])) continue;
        const fp = path.join(sdir, name);
        if (files.has(fp)) continue;
        const st = await statSafe(fp);
        if (!st || st.mtimeMs < cutoff) continue;
        await track(
          {
            path: fp, kind: "sub", sessionId: f.sessionId, subId: m[1], projectDir: f.projectDir, agentId: subAgentId(m[1]),
            parentId: f.agentId, metaPath: path.join(sdir, `agent-${m[1]}.meta.json`),
          },
          initial,
        );
      }
    }
  }
  async function poll() {
    for (const f of [...files.values()]) {
      const st = await statSafe(f.path);
      if (!st) {
        files.delete(f.path);
        continue;
      }
      if (st.size < f.offset) {
        f.offset = 0;
        f.partialBuf = Buffer.alloc(0);
      }
      if (st.size > f.offset) {
        const lag = st.size - f.offset;
        const start = lag > MAX_READ ? st.size - MAX_READ : f.offset;
        if (lag > MAX_READ) f.partialBuf = Buffer.alloc(0);
        await readRange(f, start, st.size, false, lag > MAX_READ);
        f.offset = st.size;
        f.mtimeMs = st.mtimeMs;
      }
      if (f.kind === "sub") await checkMeta(f, false);
    }
  }
  function sweep() {
    const now = Date.now();
    const fileOf = new Map([...files.values()].map((f) => [f.agentId, f]));
    for (const [id, a] of [...F.agents]) {
      const m = F.meta.get(id);
      if (!m) continue;
      if (m.kind === "sub" && m.finished && now - (m.finishedAt || now) > o.keepDoneMinutes * 60e3) {
        for (const [p, f] of files) if (f.agentId === id) files.delete(p);
        F.remove(id);
        continue;
      }
      const quiet = now - m.lastActivity;
      const fl = fileOf.get(id);
      if (["thinking", "working", "handoff", "completed"].includes(a.state) && quiet > IDLE_MS && !(fl && toolRunning(fl, now))) {
        if (!(m.kind === "sub" && m.finished)) F.upsert(id, { state: "idle", currentTask: "En espera", tool: "", toolDetail: "" });
      } else if (a.state === "approval_needed" && !F.pendingFor(id) && quiet > 10 * 60e3) {
        F.upsert(id, { state: "idle", currentTask: "En espera", tool: "", toolDetail: "" });
      }
    }
    for (const f of [...files.values()]) {
      if (f.kind === "main" && now - f.mtimeMs > o.sinceMinutes * 60e3) untrackSession(f.sessionId);
    }
  }
  return {
    files,
    async start() {
      await discover(true);
      setInterval(() => {
        if (busy) return;
        busy = true;
        poll()
          .catch((err) => console.error("[pixel-factory] fallo leyendo logs:", err))
          .finally(() => {
            busy = false;
          });
      }, 1000).unref();
      setInterval(() => {
        discover(false).catch((err) => console.error("[pixel-factory] fallo buscando sesiones:", err));
      }, 5000).unref();
      setInterval(sweep, 10000).unref();
      setInterval(() => {
        const now = Date.now();
        for (const f of files.values()) settleZone(f, now, false, false);
      }, 5000).unref();
      refreshPrStatus();
      setInterval(refreshPrStatus, 30000).unref();
    },
    cwdFor(sessionId) {
      for (const f of files.values()) if (f.kind === "main" && f.sessionId === sessionId) return f.cwd;
      return "";
    },
    ensureMain(sessionId) {
      const id = mainId(sessionId);
      if (!F.agents.has(id)) {
        F.meta.set(id, { kind: "main", sessionId, subId: null, lastActivity: Date.now(), finished: false });
        F.upsert(id, { name: `Sesión #${sessionId.slice(0, 4)}`, zone: "planning", role: "Sesión principal", avatar: "scientist", state: "idle" });
      }
      return id;
    },
    resolveAgent(sessionId, subId) {
      if (subId && SUB_RE.test(subId) && F.agents.has(subAgentId(subId))) return subAgentId(subId);
      return this.ensureMain(sessionId);
    },
  };
}

/* --------------------------------------------------------------- questions */

/** Keeps only the AskUserQuestion fields the panel shows, clipped. */
function sanitizeQuestions(qs) {
  if (!Array.isArray(qs)) return [];
  return qs
    .slice(0, 4)
    .map((q) =>
      q && typeof q === "object" && typeof q.question === "string" && q.question.trim()
        ? {
            question: q.question.slice(0, 600),
            header: clip(q.header, 30),
            multiSelect: q.multiSelect === true,
            options: (Array.isArray(q.options) ? q.options : [])
              .slice(0, 8)
              .filter((op) => op && typeof op === "object" && typeof op.label === "string" && op.label.trim())
              .map((op) => ({ label: op.label.slice(0, 200), description: clip(op.description, 300) })),
          }
        : null,
    )
    .filter(Boolean);
}
/** Validates the panel's answers against the pending questions; every question needs one. */
function normalizeAnswers(questions, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "answers debe ser un objeto");
  const out = {};
  for (const q of questions) {
    const v = raw[q.question];
    const vals = (Array.isArray(v) ? v : [v]).filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim());
    if (!vals.length) throw new HttpError(400, `Falta la respuesta a «${clip(q.question, 60)}»`);
    if (!q.multiSelect && vals.length > 1) throw new HttpError(400, `«${clip(q.question, 60)}» admite una sola respuesta`);
    if (vals.length > 8 || vals.some((x) => x.length > 1000)) throw new HttpError(400, "Respuesta demasiado larga");
    out[q.question] = vals.join(", ");
  }
  return out;
}

/* -------------------------------------------------------------------- demo */

function startDemo(F) {
  const parsed = safeJsonParse(fs.readFileSync(EXAMPLE_PATH, "utf8"));
  if (!parsed.ok || !Array.isArray(parsed.value)) throw new Error("assets/example-events.json no es un array JSON válido");
  const events = parsed.value.filter((e) => e && typeof e === "object" && e.agentId).sort((a, b) => (a.t || 0) - (b.t || 0));
  const run = async () => {
    for (;;) {
      let prev = 0;
      for (const ev of events) {
        const t = typeof ev.t === "number" ? ev.t : prev;
        await new Promise((r) => setTimeout(r, Math.max(0, (t - prev) * 1000)));
        prev = t;
        const { t: _t, agentId, ...fields } = ev;
        const id = String(agentId);
        if (fields.tool) F.log(id, "tool", `${fields.tool}${fields.toolDetail ? ": " + fields.toolDetail : ""}`);
        else if (fields.currentTask && fields.state !== "approval_needed") F.log(id, "assistant", fields.currentTask);
        if (fields.message) F.log(id, fields.packageRoute === "out" ? "bg" : "assistant", fields.message);
        if (fields.state === "approval_needed" && typeof fields.questionText === "string") {
          const options = Array.isArray(fields.options) ? fields.options.filter((x) => typeof x === "string").slice(0, 9) : [];
          fields.approval = {
            requestId: `demo-${crypto.randomUUID().slice(0, 8)}`, kind: "text_question", tool: "", text: fields.questionText, options,
            input: "", truncated: false, inputHash: "demo", expiresAt: Date.now() + 30 * 60e3,
          };
          F.log(id, "assistant", fields.questionText);
          delete fields.questionText;
          delete fields.options;
        } else if (fields.state === "approval_needed" && Array.isArray(fields.questions)) {
          const questions = sanitizeQuestions(fields.questions);
          delete fields.questions;
          fields.approval = {
            requestId: `demo-${crypto.randomUUID().slice(0, 8)}`, kind: "question", tool: "AskUserQuestion", questions,
            input: "", truncated: false, inputHash: "demo", expiresAt: Date.now() + 45000,
          };
        } else if (fields.state === "approval_needed") {
          fields.approval = {
            requestId: `demo-${crypto.randomUUID().slice(0, 8)}`, tool: fields.tool || "demo",
            input: JSON.stringify({ command: fields.toolDetail || "" }, null, 2), truncated: false, inputHash: "demo", expiresAt: Date.now() + 20000,
          };
        }
        F.upsert(id, fields);
      }
      await new Promise((r) => setTimeout(r, 6000));
      for (const id of [...F.agents.keys()]) F.remove(id);
    }
  };
  run().catch((err) => console.error("[pixel-factory] la demo se detuvo:", err));
}

/* ------------------------------------------------------------------ server */

function startServer(o, F, tailer, token, ledger) {
  const allowedHosts = new Set([`localhost:${o.port}`, `127.0.0.1:${o.port}`]);
  const allowedOrigins = new Set([`http://localhost:${o.port}`, `http://127.0.0.1:${o.port}`]);
  const BASE = {
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
    "X-Frame-Options": "DENY", "Cross-Origin-Resource-Policy": "same-origin",
  };
  const PAGE_CSP =
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

  const send = (res, status, body, type, extra) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
    res.writeHead(status, { ...BASE, "Content-Type": type, "Content-Length": buf.length, ...extra });
    res.end(buf);
  };
  const json = (res, status, obj, extra) => send(res, status, JSON.stringify(obj), "application/json; charset=utf-8", extra);
  const tokenOk = (req) => {
    const got = req.headers["x-factory-token"];
    if (typeof got !== "string") return false;
    const a = Buffer.from(got);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const sameOrigin = (req) => {
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin)) return false;
    const site = req.headers["sec-fetch-site"];
    return !site || site === "same-origin" || site === "none";
  };
  const readJson = (req) =>
    new Promise((resolve, reject) => {
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) {
        reject(new HttpError(415, "Content-Type debe ser application/json"));
        return;
      }
      let size = 0;
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new HttpError(413, "Cuerpo demasiado grande"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        const parsed = safeJsonParse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          reject(new HttpError(400, "JSON inválido"));
          return;
        }
        resolve(parsed.value);
      });
      req.on("error", reject);
    });

  function rateOk(sessionId) {
    const now = Date.now();
    const list = (F.rate.get(sessionId) || []).filter((t) => now - t < 60e3);
    if (list.length >= ORDERS_PER_MINUTE) {
      F.rate.set(sessionId, list);
      return false;
    }
    list.push(now);
    F.rate.set(sessionId, list);
    return true;
  }

  function handleCommand(body) {
    const kind = body.kind;
    if (!["command", "approve", "deny", "stop", "answer", "reply", "rename", "dismiss"].includes(kind)) {
      throw new HttpError(400, "kind debe ser command, approve, deny, stop, answer, reply, rename o dismiss");
    }
    const agentId = clip(body.agentId, 80);
    const a = F.agents.get(agentId);
    if (!a) throw new HttpError(404, "Operador desconocido");
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (kind === "rename") {
      // A local alias for the factory only: the Claude Code session keeps its own name.
      if (!ALIAS_KEY_RE.test(agentId)) throw new HttpError(400, "Este operador no admite alias");
      const name = clip(oneLine(text), 40);
      if (name) F.aliases.set(agentId, name);
      else F.aliases.delete(agentId);
      F.saveAliases();
      // Pass the log name: upsert keeps it as baseName and shows the alias on top when there is one.
      F.upsert(agentId, { name: a.baseName || a.name || agentId });
      return { ok: true, message: name ? `Ahora se llama «${name}» en la fábrica` : "Nombre original restaurado" };
    }
    if (kind === "dismiss") {
      // «Done» for a finished reply the user has read: it leaves TE TOCA until the session does something new.
      // Approvals and questions still need an answer, so they cannot be dismissed.
      if (a.state !== "awaiting" || a.approval || F.pendingFor(agentId)) throw new HttpError(409, "Solo se marca como hecha una sesión que espera tras terminar su turno");
      F.upsert(agentId, { state: "idle", currentTask: "Revisada", tool: "", toolDetail: "", message: "" });
      const m = F.meta.get(agentId);
      if (m && m.kind === "main") F.onDismiss(m.sessionId, Date.now());
      return { ok: true, message: "Marcada como hecha" };
    }
    if ((kind === "command" || kind === "reply") && (!text || text.length > 2000)) throw new HttpError(400, "El texto debe tener entre 1 y 2000 caracteres");
    const m = F.meta.get(agentId);
    if (o.demo || !m) {
      if (kind === "reply") {
        if (!a.approval || a.approval.kind !== "text_question") throw new HttpError(409, "No hay una pregunta pendiente");
        F.log(agentId, "order", `Tu respuesta: ${text}`);
        F.upsert(agentId, { state: "thinking", currentTask: "Respuesta recibida (demo)", message: clip(text, 140) });
      } else if (kind === "answer") {
        if (!a.approval || a.approval.kind !== "question") throw new HttpError(409, "No hay una pregunta pendiente");
        const ans = normalizeAnswers(a.approval.questions, body.answers);
        F.upsert(agentId, { state: "thinking", currentTask: "Respuesta recibida (demo)", message: clip(Object.values(ans).join(" · "), 140) });
      } else if (kind === "approve" || kind === "deny") {
        if (!a.approval) throw new HttpError(409, "No hay una aprobación pendiente");
        F.upsert(agentId, { state: "working", currentTask: kind === "approve" ? "Aprobado desde el panel (demo)" : "Denegado (demo)" });
      } else if (kind === "stop") {
        F.upsert(agentId, { state: "idle", currentTask: "Detenida (demo)", tool: "", toolDetail: "" });
      } else {
        F.log(agentId, "order", `Orden desde el panel: ${text}`);
        F.upsert(agentId, { message: `Orden recibida (demo): ${clip(text, 100)}`, packageRoute: "in", packageLabel: "orden" });
      }
      return { ok: true, message: "Modo demo: orden simulada" };
    }
    if (kind === "answer") {
      const p = F.pending.get(clip(body.requestId, 80));
      if (!p || p.agentId !== agentId || p.kind !== "question") throw new HttpError(409, "No hay una pregunta pendiente con ese id");
      if (Date.now() > p.expiresAt) {
        F.pending.delete(p.requestId);
        throw new HttpError(410, "Plazo vencido: responde en la terminal");
      }
      if (String(body.inputHash || "") !== p.inputHash) throw new HttpError(409, "La pregunta cambió: vuelve a leerla");
      const answers = normalizeAnswers(p.questions, body.answers);
      F.log(agentId, "order", `Tu respuesta: ${Object.entries(answers).map(([q, v]) => `${clip(q, 60)} → ${v}`).join(" · ")}`);
      F.writeDecision(p, "answer", false, JSON.stringify(answers));
      F.upsert(agentId, { state: "thinking", currentTask: "Respuesta enviada desde el panel", tool: "", toolDetail: "", message: "" });
      return { ok: true, message: "Respuesta enviada: la sesión continúa" };
    }
    if (kind === "reply") {
      const rid = clip(body.requestId, 80);
      const p = F.pending.get(rid);
      if (!p || p.agentId !== agentId || p.kind !== "text_question") {
        // The session moved on (or the wait ended) after the card was drawn: drop the stale card.
        if (a.approval && a.approval.requestId === rid) F.upsert(agentId, { state: "awaiting", waitKind: "question", currentTask: "Esperando tu respuesta en la terminal" });
        throw new HttpError(410, "La sesión ya no espera esta respuesta: escríbela en la terminal o envíala como orden");
      }
      if (Date.now() > p.expiresAt) {
        F.pending.delete(p.requestId);
        throw new HttpError(410, "Plazo vencido: responde en la terminal");
      }
      if (String(body.inputHash || "") !== p.inputHash) throw new HttpError(409, "La pregunta cambió: vuelve a leerla");
      F.writeDecision(p, "reply", false, text);
      F.log(agentId, "order", `Tu respuesta: ${text}`);
      F.upsert(agentId, { state: "thinking", currentTask: "Respuesta enviada desde el panel", tool: "", toolDetail: "", message: "" });
      return { ok: true, message: "Respuesta enviada: la sesión continúa" };
    }
    if (kind === "approve" || kind === "deny") {
      const p = F.pending.get(clip(body.requestId, 80));
      if (p && p.kind === "question") throw new HttpError(409, "Es una pregunta: elige las respuestas y pulsa RESPONDER");
      if (p && p.kind === "text_question") throw new HttpError(409, "Es una pregunta: responde con una opción o con texto");
      if (!p || p.agentId !== agentId) throw new HttpError(409, "No hay una aprobación pendiente con ese id");
      if (Date.now() > p.expiresAt) {
        F.pending.delete(p.requestId);
        throw new HttpError(410, "Plazo vencido: decide en la terminal");
      }
      if (String(body.inputHash || "") !== p.inputHash) throw new HttpError(409, "La petición cambió: revisa la entrada antes de decidir");
      if (kind === "approve" && p.truncated) throw new HttpError(422, "Entrada truncada: apruébala en la terminal");
      F.writeDecision(p, kind === "approve" ? "allow" : "deny", false);
      F.upsert(agentId, { state: "working", currentTask: kind === "approve" ? "Aprobado desde el panel" : "Denegado desde el panel", message: "" });
      return { ok: true, message: kind === "approve" ? "Aprobado: la sesión continúa" : "Denegado: la sesión recibe el motivo" };
    }
    if (!rateOk(m.sessionId)) throw new HttpError(429, `Máximo ${ORDERS_PER_MINUTE} órdenes por minuto y sesión`);
    if (kind === "stop") {
      const p = F.pendingFor(agentId);
      if (p && Date.now() <= p.expiresAt) {
        // The waiting permission request carries the interrupt; queueing a stop as well would deny the next turn's first tool.
        F.writeDecision(p, "deny", true);
        F.upsert(agentId, { state: "idle", currentTask: "Detenida desde el panel", tool: "", toolDetail: "", message: "" });
        return { ok: true, message: "Sesión detenida: se interrumpe" };
      }
    }
    const redirected = m.kind === "sub" && m.finished;
    const target = m.kind === "sub" && !m.finished ? m.subId : "main";
    F.appendInbox(m.sessionId, { id: crypto.randomUUID(), ts: Date.now(), kind, text: kind === "stop" ? "" : text, target, targetName: a.name });
    F.log(agentId, "order", kind === "stop" ? "DETENER en cola" : `Orden desde el panel (en cola): ${text}`);
    F.upsert(
      agentId,
      kind === "stop" ? { message: "Orden DETENER LÍNEA en cola" } : { message: `Orden en cola: ${clip(text, 100)}`, packageRoute: "in", packageLabel: "orden" },
    );
    const where = redirected ? " (el subagente ya terminó: va a la sesión principal)" : "";
    return {
      ok: true,
      message: kind === "stop" ? `Parada en cola: se aplica en su próxima herramienta${where}` : `Orden en cola: llega en su próxima herramienta o al terminar el turno${where}`,
    };
  }

  function handleHookEvent(body) {
    const ev = body.event;
    if (ev === "permission_request" || ev === "question_request" || ev === "text_question" || ev === "notification" || ev === "delivered") {
      const sessionId = clip(body.sessionId, 64);
      if (!SESSION_RE.test(sessionId)) throw new HttpError(400, "sessionId inválido");
      const agentId = tailer ? tailer.resolveAgent(sessionId, clip(body.agentId, 64)) : null;
      if (!agentId) throw new HttpError(409, "Bridge en modo demo");
      if (ev === "delivered") {
        F.lastDelivered.set(agentId, Date.now());
        // Queued orders keep the turn going: a text question registered for the same stop no longer waits.
        const pq = F.pendingFor(agentId);
        if (pq && pq.kind === "text_question") F.writeDecision(pq, "cancel", false);
        F.upsert(agentId, { message: "Orden entregada a la sesión" });
        return { ok: true };
      }
      if (ev === "notification") {
        const a = F.agents.get(agentId);
        if (body.notificationType === "permission_prompt" && !F.pendingFor(agentId) && a && a.state !== "approval_needed") {
          F.upsert(agentId, { state: "approval_needed", currentTask: "Permiso pendiente en la terminal", message: "" });
        }
        return { ok: true };
      }
      const requestId = crypto.randomUUID();
      // watchers = open panels; with none, the hook skips waiting and the terminal asks right away.
      const watchers = F.clients.size;
      if (ev === "text_question") {
        // A question Claude asked in plain text at the end of its turn; the Stop hook waits for a reply.
        const text = typeof body.text === "string" ? body.text.slice(0, 4000).trim() : "";
        if (!text) throw new HttpError(400, "text vacío");
        const inputHash = clip(body.inputHash, 128);
        if (!/^[a-f0-9]{64}$/.test(inputHash)) throw new HttpError(400, "inputHash inválido");
        const options = (Array.isArray(body.options) ? body.options : [])
          .filter((x) => typeof x === "string" && x.trim())
          .slice(0, 9)
          .map((x) => clip(oneLine(x), 80));
        // The Stop hook also delivers queued orders; when it just did, the turn goes on and nobody needs to answer.
        if (Date.now() - (F.lastDelivered.get(agentId) || 0) < 15000) return { ok: true, skipped: true };
        const prev = F.pendingFor(agentId);
        if (prev && prev.kind === "text_question") F.writeDecision(prev, "cancel", false);
        const waitMs = Math.min(TEXT_QUESTION_MAX_MS, Math.max(5000, Number.isFinite(body.waitMs) ? Math.round(body.waitMs) : 30 * 60e3));
        const p = { requestId, sessionId, agentId, inputHash, truncated: false, kind: "text_question", createdAt: Date.now(), expiresAt: Date.now() + waitMs };
        F.pending.set(requestId, p);
        F.upsert(agentId, {
          state: "approval_needed", currentTask: "Pregunta en el chat", tool: "", toolDetail: "",
          message: "Pregunta pendiente: responde en el panel o en la terminal",
          approval: { requestId, kind: "text_question", tool: "", text, options, input: "", truncated: false, inputHash, expiresAt: p.expiresAt },
        });
        F.log(agentId, "question", options.length ? `Pregunta con ${options.length} opciones: responde en el panel` : "Pregunta pendiente: responde en el panel");
        return { ok: true, requestId, watchers };
      }
      if (ev === "question_request") {
        const questions = sanitizeQuestions(body.questions);
        if (!questions.length) throw new HttpError(400, "questions vacío o inválido");
        const inputHash = clip(body.inputHash, 128);
        if (!/^[a-f0-9]{64}$/.test(inputHash)) throw new HttpError(400, "inputHash inválido");
        const waitMs = Math.min(80000, Math.max(5000, Number.isFinite(body.waitMs) ? Math.round(body.waitMs) : 45000));
        const p = { requestId, sessionId, agentId, inputHash, truncated: false, kind: "question", questions, expiresAt: Date.now() + waitMs };
        F.pending.set(requestId, p);
        const first = questions[0];
        F.upsert(agentId, {
          state: "approval_needed", currentTask: `Pregunta: ${clip(first.header || first.question, 70)}`, tool: "AskUserQuestion",
          toolDetail: clip(first.question, 160), message: "Pregunta pendiente: responde en el panel o en la terminal",
          approval: { requestId, kind: "question", tool: "AskUserQuestion", questions, input: "", truncated: false, inputHash, expiresAt: p.expiresAt },
        });
        return { ok: true, requestId, watchers };
      }
      const waitMs = Math.min(60000, Math.max(1000, Number.isFinite(body.waitMs) ? Math.round(body.waitMs) : 20000));
      const inputText = typeof body.toolInput === "string" ? body.toolInput.slice(0, 20000) : "";
      const p = {
        requestId, sessionId, agentId, inputHash: clip(body.inputHash, 128), truncated: Boolean(body.truncated),
        expiresAt: Date.now() + waitMs,
      };
      if (!/^[a-f0-9]{64}$/.test(p.inputHash)) throw new HttpError(400, "inputHash inválido");
      F.pending.set(requestId, p);
      const toolName = clip(body.toolName, 80);
      const parsed = safeJsonParse(inputText);
      const d = describeTool(toolName, parsed.ok ? parsed.value : {}, tailer.cwdFor(sessionId));
      F.upsert(agentId, {
        state: "approval_needed", currentTask: `Esperando aprobación: ${d.task}`, tool: d.toolLabel, toolDetail: d.detail,
        message: "Permiso pendiente: decide en el panel o en la terminal",
        approval: { requestId, kind: "permission", tool: toolName, input: inputText, truncated: p.truncated, inputHash: p.inputHash, expiresAt: p.expiresAt },
      });
      return { ok: true, requestId, watchers };
    }
    if (ev === "permission_resolved") {
      const p = F.pending.get(clip(body.requestId, 80));
      if (p) {
        F.pending.delete(p.requestId);
        const a = F.agents.get(p.agentId);
        if (a && a.approval && a.approval.requestId === p.requestId) {
          const what = p.kind === "question" || p.kind === "text_question" ? "la pregunta se responde" : "el permiso se decide";
          // A text question has no terminal dialog: once the hook stops waiting, the turn is over and it is the user's turn.
          if (p.kind === "text_question") {
            F.upsert(p.agentId, { state: "awaiting", waitKind: "question", currentTask: "Esperando tu respuesta en la terminal", message: `Sin respuesta en el panel: ${what} en la terminal` });
          } else {
            F.upsert(p.agentId, { approval: { ...a.approval, expired: true }, message: `Sin respuesta en el panel: ${what} en la terminal` });
          }
        }
      }
      return { ok: true };
    }
    throw new HttpError(400, "Evento de hook desconocido");
  }

  async function handle(req, res) {
    const host = String(req.headers.host || "").toLowerCase();
    if (!allowedHosts.has(host)) return json(res, 403, { error: "Host no permitido" });
    const url = new URL(req.url || "/", `http://127.0.0.1:${o.port}`);
    const route = `${req.method} ${url.pathname}`;
    if (req.method === "OPTIONS") return send(res, 204, "", "text/plain");
    if (route === "GET /") return send(res, 200, livePage(), "text/html; charset=utf-8", { "Content-Security-Policy": PAGE_CSP });
    if (route === "GET /app.js") return send(res, 200, buildApp(null), "text/javascript; charset=utf-8");
    if (req.method === "GET" && VENDOR[url.pathname]) {
      return send(res, 200, fs.readFileSync(VENDOR[url.pathname]), "text/javascript; charset=utf-8", { "Cache-Control": "max-age=3600" });
    }
    if (route === "GET /health") {
      const body = { ok: true, app: "pixel-factory", mode: o.demo ? "demo" : "live" };
      const nonce = req.headers["x-factory-nonce"];
      // Lets hook.mjs prove it is talking to this bridge (and not to whatever reused the port) before sending anything.
      if (typeof nonce === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(nonce)) body.proof = hmac(token, ["health", nonce]);
      return json(res, 200, body, { "Access-Control-Allow-Origin": "*", "Cross-Origin-Resource-Policy": "cross-origin" });
    }
    if (!tokenOk(req)) return json(res, 401, { error: "Token ausente o incorrecto" });
    if (route === "GET /events") {
      if (F.clients.size >= MAX_CLIENTS) return json(res, 503, { error: "Demasiadas pestañas conectadas" });
      res.writeHead(200, { ...BASE, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
      res.write(`event: snapshot\ndata: ${JSON.stringify(F.snapshot())}\n\n`);
      F.clients.add(res);
      const ping = setInterval(() => res.write(": ping\n\n"), 15000);
      req.on("close", () => {
        clearInterval(ping);
        F.clients.delete(res);
      });
      return undefined;
    }
    if (route === "GET /transcript") {
      const agentId = clip(url.searchParams.get("agentId"), 80);
      if (!F.agents.has(agentId)) return json(res, 404, { error: "Operador desconocido" });
      const after = Number(url.searchParams.get("after"));
      const ring = F.transcript.get(agentId) || [];
      const entries = Number.isFinite(after) && after > 0 ? ring.filter((e) => e.seq > after) : ring;
      return json(res, 200, { entries, last: F.tseq }, { "Cache-Control": "no-store" });
    }
    if (route === "GET /stats") {
      // Totals only. Like /transcript it stays out of the SSE stream, the snapshot and --export.
      if (!ledger) return json(res, 200, { available: false }, { "Cache-Control": "no-store" });
      return json(res, 200, { available: true, ...ledger.stats() }, { "Cache-Control": "no-store" });
    }
    if (route === "GET /skills") {
      const agentId = clip(url.searchParams.get("agentId"), 80);
      if (!F.agents.has(agentId)) return json(res, 404, { error: "Operador desconocido" });
      const map = o.demo ? DEMO_SKILLS : F.skillsFor(agentId);
      const m = F.meta.get(agentId);
      const skills = !map ? [] : o.demo ? [...map.values()] : F.withDescriptions(map, m && m.cwd);
      return json(res, 200, { known: !!map, skills }, { "Cache-Control": "no-store" });
    }
    if (req.method === "POST" && !sameOrigin(req)) return json(res, 403, { error: "Origen no permitido" });
    if (route === "POST /command") return json(res, 200, handleCommand(await readJson(req)));
    if (route === "POST /hook-event") {
      if (o.demo) return json(res, 409, { error: "Bridge en modo demo" });
      return json(res, 200, handleHookEvent(await readJson(req)));
    }
    return json(res, 404, { error: "No encontrado" });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error("[pixel-factory] error atendiendo petición:", err);
      if (!res.headersSent) json(res, status, { error: status === 500 ? "Error interno" : err.message });
      else res.end();
    });
  });
  return server;
}

/* -------------------------------------------------------------------- main */

/** True when the hooks come from the pixel-factory plugin or from a manual entry in ~/.claude/settings.json. */
function hooksInstalled() {
  const read = (p) => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") console.warn(`[pixel-factory] no se pudo leer ${p}: ${err.code || err.message}`);
      return "";
    }
  };
  const settings = read(path.join(os.homedir(), ".claude", "settings.json"));
  if (settings.includes("pixel-factory-agents/scripts/hook.mjs")) return true;
  const installed = read(path.join(os.homedir(), ".claude", "plugins", "installed_plugins.json"));
  const parsed = safeJsonParse(installed || "{}");
  const ids = parsed.ok && parsed.value && parsed.value.plugins ? Object.keys(parsed.value.plugins) : [];
  const id = ids.find((k) => k.startsWith("pixel-factory@"));
  if (!id) return false;
  const enabled = safeJsonParse(settings || "{}");
  return !(enabled.ok && enabled.value && enabled.value.enabledPlugins && enabled.value.enabledPlugins[id] === false);
}

function parseArgs(argv) {
  const o = {
    port: 4321, projectsDir: path.join(os.homedir(), ".claude", "projects"), project: "", excludeProjects: [], excludePaths: [],
    sinceMinutes: 60, keepDoneMinutes: 15,
    ttlHours: 8, demo: false, force: false, exportFile: null, out: null, includeText: false, help: false,
    ticketUrl: process.env.PIXEL_FACTORY_TICKET_URL || "", gh: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v == null) throw new UsageError(`Falta el valor de ${a}`);
      i += 1;
      return v;
    };
    switch (a) {
      case "--port": o.port = intArg(next(), 1024, 65535, a); break;
      case "--projects-dir": o.projectsDir = path.resolve(next()); break;
      case "--project": o.project = next(); break;
      case "--exclude-project": o.excludeProjects.push(next()); break;
      case "--exclude-path": o.excludePaths.push(next()); break;
      case "--since-minutes": o.sinceMinutes = intArg(next(), 1, 7 * 24 * 60, a); break;
      case "--keep-done-minutes": o.keepDoneMinutes = intArg(next(), 0, 24 * 60, a); break;
      case "--ttl-hours": o.ttlHours = intArg(next(), 1, 72, a); break;
      case "--demo": o.demo = true; break;
      case "--force": o.force = true; break;
      case "--export": o.exportFile = next(); break;
      case "--out": o.out = next(); break;
      case "--include-text": o.includeText = true; break;
      case "--ticket-url": o.ticketUrl = next(); break;
      case "--no-gh": o.gh = false; break;
      case "--help": case "-h": o.help = true; break;
      default: throw new UsageError(`Opción desconocida: ${a}`);
    }
  }
  if (o.ticketUrl && !/^https:\/\/[^\s{}]+\{id\}[^\s{}]*$/.test(o.ticketUrl)) {
    throw new UsageError("--ticket-url debe empezar por https:// y contener {id} una vez");
  }
  o.exclusions = loadExclusionMatchers(o.excludePaths, o.excludeProjects);
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (o.exportFile) {
    runExport(o);
    return;
  }
  ensurePrivateDir(STATE_DIR);
  ensurePrivateDir(INBOX_DIR);
  ensurePrivateDir(DECISIONS_DIR);
  if (fs.existsSync(BRIDGE_FILE)) {
    const prev = safeJsonParse(fs.readFileSync(BRIDGE_FILE, "utf8"));
    if (prev.ok && prev.value && pidAlive(prev.value.pid) && prev.value.pid !== process.pid && !o.force) {
      throw new UsageError(`Ya hay un bridge en marcha (pid ${prev.value.pid}, puerto ${prev.value.port}). Páralo o usa --force.`);
    }
  }
  clearDir(INBOX_DIR);
  clearDir(DECISIONS_DIR);
  const token = crypto.randomBytes(32).toString("base64url");
  const F = createFactory(o, token);
  const tailer = o.demo ? null : createTailer(o, F);
  const ledger = o.demo ? null : createDayLedger(o);
  if (ledger) F.onDismiss = (sessionId, ts) => ledger.dismiss(sessionId, ts);
  const server = startServer(o, F, tailer, token, ledger);

  await new Promise((resolve, reject) => {
    server.once("error", (err) => {
      if (err.code === "EADDRINUSE") reject(new UsageError(`El puerto ${o.port} está ocupado. Usa --port <otro>.`));
      else reject(err);
    });
    server.listen(o.port, "127.0.0.1", resolve);
  });
  const info = {
    pid: process.pid,
    port: o.port,
    token,
    startedAt: new Date().toISOString(),
    exclusions: { paths: o.exclusions.rawPaths, projects: o.exclusions.projects },
  };
  fs.writeFileSync(BRIDGE_FILE, JSON.stringify(info), { mode: 0o600 });
  fs.chmodSync(BRIDGE_FILE, 0o600);

  let stopping = false;
  const shutdown = (why) => {
    if (stopping) return;
    stopping = true;
    console.log(`\n[pixel-factory] parando (${why})…`);
    try {
      const cur = safeJsonParse(fs.readFileSync(BRIDGE_FILE, "utf8"));
      if (cur.ok && cur.value && cur.value.pid === process.pid) fs.unlinkSync(BRIDGE_FILE);
      clearDir(INBOX_DIR);
      clearDir(DECISIONS_DIR);
    } catch (err) {
      console.error("[pixel-factory] no se pudo limpiar el estado:", err.message);
    }
    for (const c of F.clients) c.end();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  setTimeout(() => shutdown(`TTL de ${o.ttlHours} h`), o.ttlHours * 3600e3).unref();
  setInterval(() => {
    const now = Date.now();
    for (const [rid, p] of F.pending) if (now > p.expiresAt + 5000) F.pending.delete(rid);
    for (const name of fs.readdirSync(DECISIONS_DIR)) {
      const p = path.join(DECISIONS_DIR, name);
      const st = fs.lstatSync(p);
      if (now - st.mtimeMs > 2 * 60e3) fs.unlinkSync(p);
    }
  }, 30000).unref();

  if (o.demo) startDemo(F);
  else {
    await tailer.start();
    ledger.start();
  }

  const hooksReady = hooksInstalled();
  console.log(`
▙ Pixel Factory · bridge en marcha${o.demo ? " (DEMO)" : ""}
  Abre:      http://localhost:${o.port}/#t=${token}
  Sesiones:  ${o.demo ? "demo" : `${tailer.files.size} ficheros de log (últimos ${o.sinceMinutes} min${o.project ? `, proyecto «${o.project}»` : ""})`}
  Hooks:     ${hooksReady ? "instalados (órdenes y aprobaciones activas)" : "NO instalados: el panel verá la planta pero no podrá mandar órdenes"}
  Parar:     Ctrl+C (se apaga solo en ${o.ttlHours} h)
  El token solo vale para esta ejecución; no compartas la URL.
`);
}

main().catch((err) => {
  if (err instanceof UsageError) {
    console.error(err.message + "\n\n" + USAGE);
    process.exitCode = 1;
    return;
  }
  console.error("[pixel-factory] error fatal:", err);
  process.exitCode = 1;
});
