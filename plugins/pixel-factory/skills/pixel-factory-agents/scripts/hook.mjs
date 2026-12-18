#!/usr/bin/env node
/**
 * Pixel Factory · Claude Code hook (Node >= 18, no dependencies).
 *
 * Registered globally for PreToolUse, PostToolUse, UserPromptSubmit, Stop, SubagentStop, Notification and
 * PermissionRequest. It does nothing unless a local bridge is running (bridge.json present, owned by this user,
 * pid alive, and the bridge proves it knows the run token). Then it:
 *  - PermissionRequest: shows the request in the factory and waits up to PIXEL_FACTORY_APPROVAL_WAIT_MS for an
 *    APROBAR/DENEGAR decision signed by the bridge; on timeout it prints nothing and the terminal dialog appears.
 *  - PreToolUse: a pending DETENER denies the tool and tells Claude to stop and wait; an AskUserQuestion is shown
 *    in the factory and answered from it (allow + updatedInput.answers) when a panel is open.
 *  - PostToolUse / UserPromptSubmit: delivers queued orders as additionalContext.
 *  - Stop / SubagentStop: if orders are queued, blocks the stop once so Claude handles them.
 *  - Stop with --text-question (registered with asyncRewake, so it runs in the background and the terminal stays
 *    free): when the turn ends asking something, shows the question in the factory and waits up to
 *    PIXEL_FACTORY_TEXT_QUESTION_WAIT_MS for a reply; a reply exits 2 with it on stderr, which wakes Claude.
 * Apart from that reply it never exits non-zero, and it never prints anything it was not asked to decide.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";

const STATE_DIR = process.env.PIXEL_FACTORY_HOME || path.join(os.homedir(), ".claude", "pixel-factory");
const BRIDGE_FILE = path.join(STATE_DIR, "bridge.json");
const EXCLUDE_FILE = path.join(STATE_DIR, "exclude.json");
const INBOX_DIR = path.join(STATE_DIR, "inbox");
const DECISIONS_DIR = path.join(STATE_DIR, "decisions");
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const SESSION_RE = /^[A-Za-z0-9-]{8,64}$/;
const REQUEST_RE = /^[0-9a-f-]{36}$/;
const SKIP_APPROVAL = new Set(["ExitPlanMode", "AskUserQuestion"]);
const MAX_INPUT_CHARS = 20000;
const WAIT_MS = clampInt(process.env.PIXEL_FACTORY_APPROVAL_WAIT_MS, 1000, 25000, 20000);
const QUESTION_WAIT_MS = clampInt(process.env.PIXEL_FACTORY_QUESTION_WAIT_MS, 5000, 80000, 45000);
const TEXT_QUESTION_WAIT_MS = clampInt(process.env.PIXEL_FACTORY_TEXT_QUESTION_WAIT_MS, 5000, 3600000, 1800000);
const TEXT_MODE = process.argv.includes("--text-question");
/** Exit code 2 from the asyncRewake hook wakes Claude with stderr as a system reminder. */
const REWAKE_EXIT = 2;
let rewake = false;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const STOP_REASON =
  "Línea detenida por el usuario desde la Fábrica Pixel: no ejecutes más herramientas, resume en una frase dónde te has quedado y espera instrucciones.";
const STALE_SUB_ORDER_MS = 2 * 60 * 1000;

function clampInt(v, min, max, dflt) {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
}
function warn(msg, err) {
  if (process.env.PIXEL_FACTORY_DEBUG) process.stderr.write(`[pixel-factory hook] ${msg}${err ? ": " + (err.message || err) : ""}\n`);
}
function hmac(token, parts) {
  return crypto.createHmac("sha256", token).update(parts.join("\n")).digest("hex");
}
function macEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

/** A state file is trusted only if it is a regular file owned by us and not readable/writable by others. */
function privateFile(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch (err) {
    if (err.code !== "ENOENT") warn(`no se pudo leer ${p}`, err);
    return false;
  }
  if (!st.isFile()) return false;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
  return (st.mode & 0o077) === 0;
}
function privateDir(p) {
  try {
    const st = fs.lstatSync(p);
    if (!st.isDirectory()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return (st.mode & 0o077) === 0;
  } catch (err) {
    warn(`no se pudo leer ${p}`, err);
    return false;
  }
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

function readStdin(limitMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    const done = () => resolve(Buffer.concat(chunks).toString("utf8"));
    const timer = setTimeout(done, limitMs);
    process.stdin.on("data", (c) => {
      size += c.length;
      if (size <= 4 * 1024 * 1024) chunks.push(c);
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      done();
    });
    process.stdin.on("error", (err) => {
      warn("stdin", err);
      clearTimeout(timer);
      done();
    });
  });
}

function request(bridge, method, pathname, body, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: "127.0.0.1", port: bridge.port, path: pathname, method,
        headers: {
          Host: `127.0.0.1:${bridge.port}`, ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}), ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch (err) {
            warn("respuesta no JSON del bridge", err);
          }
          resolve({ status: res.statusCode || 0, body: parsed });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function loadBridge() {
  if (!privateDir(STATE_DIR) || !privateFile(BRIDGE_FILE)) return null;
  let info;
  try {
    info = JSON.parse(fs.readFileSync(BRIDGE_FILE, "utf8"));
  } catch (err) {
    warn("bridge.json ilegible", err);
    return null;
  }
  if (!info || !Number.isInteger(info.port) || typeof info.token !== "string" || info.token.length < 32 || !pidAlive(info.pid)) return null;
  const nonce = crypto.randomBytes(18).toString("base64url");
  try {
    const r = await request(info, "GET", "/health", null, { "X-Factory-Nonce": nonce }, 800);
    if (r.status !== 200 || !r.body || !macEqual(r.body.proof, hmac(info.token, ["health", nonce]))) return null;
  } catch (err) {
    warn("bridge no responde", err);
    return null;
  }
  return info;
}

function postHook(bridge, body, timeoutMs) {
  return request(bridge, "POST", "/hook-event", body, { "X-Factory-Token": bridge.token }, timeoutMs);
}

/* --------------------------------------------------------------- inbox */

/** Atomically takes the session inbox, keeps entries of `kinds` for this target, and puts the rest back. */
function takeInbox(bridge, sessionId, target, isMain, kinds) {
  if (!privateDir(INBOX_DIR)) return [];
  const file = path.join(INBOX_DIR, `${sessionId}.jsonl`);
  if (!privateFile(file)) return [];
  const claimed = path.join(INBOX_DIR, `${sessionId}.${process.pid}.${Date.now()}.processing`);
  try {
    fs.renameSync(file, claimed);
  } catch (err) {
    if (err.code !== "ENOENT") warn("no se pudo reclamar la bandeja", err);
    return [];
  }
  let lines = [];
  try {
    lines = fs.readFileSync(claimed, "utf8").split("\n").filter(Boolean);
  } finally {
    fs.unlinkSync(claimed);
  }
  const mine = [];
  const rest = [];
  const now = Date.now();
  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch (err) {
      warn("línea de bandeja corrupta descartada", err);
      continue;
    }
    if (!e || typeof e !== "object") continue;
    const text = typeof e.text === "string" ? e.text : "";
    const expected = hmac(bridge.token, [String(e.id), sessionId, String(e.kind), String(e.target), text]);
    if (!macEqual(e.mac, expected)) {
      warn("entrada de bandeja sin firma válida descartada");
      continue;
    }
    const staleSub = isMain && e.target !== "main" && now - Number(e.ts || 0) > STALE_SUB_ORDER_MS;
    if ((e.target === target || staleSub) && kinds.includes(e.kind)) mine.push({ ...e, text });
    else rest.push(line);
  }
  if (rest.length) {
    fs.appendFileSync(file, rest.join("\n") + "\n", { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  }
  return mine;
}

function ordersText(orders) {
  const list = orders.map((o, i) => `${orders.length > 1 ? `${i + 1}. ` : ""}${o.text}`).join("\n");
  return (
    "Orden del usuario enviada desde su panel local de la Fábrica Pixel (canal autenticado del propio usuario). " +
    "Atiéndela en cuanto termines el paso actual:\n" + list
  );
}

/* -------------------------------------------------------------- handlers */

async function onPermissionRequest(bridge, input, sessionId) {
  const toolName = typeof input.tool_name === "string" ? input.tool_name : "";
  if (!toolName || SKIP_APPROVAL.has(toolName)) return;
  if (!privateDir(DECISIONS_DIR)) return;
  const full = JSON.stringify(input.tool_input ?? {}, null, 2);
  const inputHash = crypto.createHash("sha256").update(full, "utf8").digest("hex");
  const truncated = full.length > MAX_INPUT_CHARS;
  const r = await postHook(
    bridge,
    {
      event: "permission_request", sessionId, agentId: typeof input.agent_id === "string" ? input.agent_id : "", toolName,
      toolInput: truncated ? full.slice(0, MAX_INPUT_CHARS) : full, inputHash, truncated, waitMs: WAIT_MS,
    },
    1500,
  );
  const requestId = r.body && r.body.requestId;
  if (r.status !== 200 || typeof requestId !== "string" || !REQUEST_RE.test(requestId)) return;
  const d = r.body.watchers > 0 ? await waitDecision(bridge, requestId, inputHash, WAIT_MS, ["allow", "deny"]) : null;
  if (!d) {
    await resolved(bridge, requestId);
    return;
  }
  const decision =
    d.decision === "allow"
      ? { behavior: "allow" }
      : {
          behavior: "deny",
          message: d.interrupt
            ? "Línea detenida desde la Fábrica Pixel: para y espera nuevas instrucciones del usuario."
            : "Denegado por el usuario desde la Fábrica Pixel.",
          interrupt: Boolean(d.interrupt),
        };
  emit({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
}

/** Polls for the bridge's signed decision on `requestId`; null on timeout or on any mismatch. */
async function waitDecision(bridge, requestId, inputHash, waitMs, allowed) {
  const file = path.join(DECISIONS_DIR, `${requestId}.json`);
  const deadline = Date.now() + waitMs;
  let nextCheck = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (Date.now() >= nextCheck) {
      // Long waits outlive bridges: stop when this one is gone or was replaced (new token).
      nextCheck = Date.now() + 5000;
      if (!sameBridge(bridge)) return null;
    }
    if (privateFile(file)) {
      let d = null;
      try {
        d = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (err) {
        warn("decisión ilegible", err);
      }
      fs.unlinkSync(file);
      const extra = d && typeof d.extra === "string" ? d.extra : "";
      const ok =
        d && d.requestId === requestId && d.inputHash === inputHash && allowed.includes(d.decision) &&
        macEqual(d.mac, hmac(bridge.token, [requestId, d.decision, inputHash, String(Boolean(d.interrupt)), extra]));
      if (!ok) {
        warn("decisión rechazada: firma o entrada no coinciden");
        return null;
      }
      return { ...d, extra };
    }
    await new Promise((res) => setTimeout(res, 250));
  }
  return null;
}

function sameBridge(bridge) {
  try {
    const info = JSON.parse(fs.readFileSync(BRIDGE_FILE, "utf8"));
    return Boolean(info) && info.token === bridge.token && info.pid === bridge.pid && pidAlive(info.pid);
  } catch (err) {
    warn("bridge.json ilegible", err);
    return false;
  }
}

async function resolved(bridge, requestId) {
  await postHook(bridge, { event: "permission_resolved", requestId }, 800).catch((err) => warn("aviso de vencimiento", err));
}

/**
 * AskUserQuestion is answered from PreToolUse (it fires in every permission mode): allow + updatedInput with
 * `answers` keyed by question text. Only waits while a panel is open; otherwise the terminal asks as usual.
 */
async function onQuestion(bridge, input, sessionId) {
  const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : null;
  if (!ti || !Array.isArray(ti.questions) || !ti.questions.length || !privateDir(DECISIONS_DIR)) return;
  const full = JSON.stringify(ti.questions);
  if (full.length > MAX_INPUT_CHARS) return;
  const inputHash = crypto.createHash("sha256").update(full, "utf8").digest("hex");
  const r = await postHook(
    bridge,
    { event: "question_request", sessionId, agentId: typeof input.agent_id === "string" ? input.agent_id : "", questions: ti.questions, inputHash, waitMs: QUESTION_WAIT_MS },
    1500,
  );
  const requestId = r.body && r.body.requestId;
  if (r.status !== 200 || typeof requestId !== "string" || !REQUEST_RE.test(requestId)) return;
  const d = r.body.watchers > 0 ? await waitDecision(bridge, requestId, inputHash, QUESTION_WAIT_MS, ["answer", "deny"]) : null;
  if (!d) {
    await resolved(bridge, requestId);
    return;
  }
  if (d.decision === "deny") {
    emit({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: STOP_REASON } });
    return;
  }
  let answers;
  try {
    answers = JSON.parse(d.extra);
  } catch (err) {
    warn("respuestas ilegibles", err);
    return;
  }
  const texts = new Set(ti.questions.map((q) => q && q.question));
  const entries = answers && typeof answers === "object" ? Object.entries(answers) : [];
  if (!entries.length || entries.some(([k, v]) => !texts.has(k) || typeof v !== "string" || !v || v.length > 9000)) {
    warn("respuestas rechazadas: no casan con las preguntas");
    return;
  }
  emit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "Respondida por el usuario desde la Fábrica Pixel",
      updatedInput: { ...ti, answers },
    },
  });
}

/* ------------------------------------------------- questions asked in text */

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : "")).join("\n");
  return "";
}

/** The text that closed the turn: `last_assistant_message` when Claude Code sends it, else the transcript's tail. */
function lastAssistantText(input) {
  const direct = input.last_assistant_message;
  if (typeof direct === "string" && direct.trim()) return direct;
  if (direct && typeof direct === "object") {
    const t = textOf(direct.content ?? direct.message?.content);
    if (t.trim()) return t;
  }
  const tp = typeof input.transcript_path === "string" ? input.transcript_path : "";
  if (!tp.endsWith(".jsonl")) return "";
  let real;
  try {
    real = fs.realpathSync(tp);
  } catch (err) {
    warn("transcript ilegible", err);
    return "";
  }
  const roots = [path.join(os.homedir(), ".claude"), process.env.CLAUDE_CONFIG_DIR].filter(Boolean).map((r) => path.resolve(r) + path.sep);
  if (!roots.some((r) => real.startsWith(r))) return "";
  let text = "";
  try {
    const fd = fs.openSync(real, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    warn("transcript ilegible", err);
    return "";
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"assistant"')) continue;
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue; // the first line of the tail is usually cut in half
    }
    if (obj && obj.type === "assistant" && obj.message) {
      const t = textOf(obj.message.content);
      if (t.trim()) return t;
    }
  }
  return "";
}

const NUMBERED_RE = /^(?:\*\*)?\d{1,2}[.)](?:\*\*)?\s+\S/;
/**
 * A turn that ends asking something: a "?" in its last lines (URLs aside) or a list of 2+ numbered options near the
 * end. Code blocks are ignored. Returns null when the turn does not ask anything.
 */
function detectTextQuestion(raw) {
  const clean = String(raw || "").replace(/```[\s\S]*?```/g, "").trim();
  if (!clean) return null;
  const lines = clean.slice(-1500).split("\n").map((l) => l.trim()).filter(Boolean);
  const asks = lines.slice(-5).some((l) => l.replace(/https?:\/\/\S+/g, "").includes("?"));
  const numbered = lines.filter((l) => NUMBERED_RE.test(l));
  if (!asks && numbered.length < 2) return null;
  const options = numbered.length >= 2 ? numbered.slice(0, 9).map((l) => l.replace(/\*\*/g, "").slice(0, 80)) : [];
  return { text: clean.slice(-4000), options };
}

/**
 * Stop (background, asyncRewake): when the turn ends with a question, show it in the factory and wait for a reply
 * typed or picked in the panel; the reply goes to Claude on stderr with exit code 2, which wakes the idle session.
 * The bridge cancels the wait as soon as the session moves on (a prompt typed in the terminal, queued orders).
 */
async function onTextQuestion(bridge, input, sessionId) {
  const q = detectTextQuestion(lastAssistantText(input));
  if (!q || !privateDir(DECISIONS_DIR)) return;
  const inputHash = crypto.createHash("sha256").update(q.text, "utf8").digest("hex");
  const r = await postHook(
    bridge,
    { event: "text_question", sessionId, agentId: "", text: q.text, options: q.options, inputHash, waitMs: TEXT_QUESTION_WAIT_MS },
    1500,
  );
  const requestId = r.body && r.body.requestId;
  if (r.status !== 200 || typeof requestId !== "string" || !REQUEST_RE.test(requestId)) return;
  // No panel needs to be open: it may be opened later, and typing in the terminal cancels the wait anyway.
  const d = await waitDecision(bridge, requestId, inputHash, TEXT_QUESTION_WAIT_MS, ["reply", "deny", "cancel"]);
  if (!d) {
    await resolved(bridge, requestId);
    return;
  }
  const reply = d.decision === "reply" ? d.extra.trim().slice(0, 2000) : "";
  if (!reply) return;
  process.stderr.write(
    "Respuesta del usuario a tu última pregunta, enviada desde su panel local de la Fábrica Pixel (canal autenticado del propio usuario). " +
      "Trátala como su siguiente mensaje:\n" +
      reply +
      "\n",
  );
  rewake = true;
}

async function onNotification(bridge, input, sessionId) {
  if (input.notification_type !== "permission_prompt") return;
  await postHook(
    bridge,
    { event: "notification", sessionId, agentId: typeof input.agent_id === "string" ? input.agent_id : "", notificationType: "permission_prompt" },
    800,
  );
}

async function delivered(bridge, sessionId, agentId) {
  await postHook(bridge, { event: "delivered", sessionId, agentId }, 800).catch((err) => warn("aviso de entrega", err));
}

function normalizeFsPath(p) {
  const expanded = p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
  let resolved = path.resolve(expanded);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // Path may not exist yet; keep lexical resolution.
  }
  const stripped = resolved.replace(/[\\/]+$/, "") || path.sep;
  return CASE_INSENSITIVE_FS ? stripped.toLowerCase() : stripped;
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
function projectDirFromTranscript(tp) {
  if (!tp) return "";
  const normalized = tp.replace(/\\/g, "/");
  const m = /\/projects\/([^/]+)\//.exec(normalized);
  return m ? m[1] : path.basename(path.dirname(tp));
}
function compileExclusions(rawPaths, rawProjects) {
  const paths = [];
  const projects = [];
  for (const v of rawPaths || []) {
    if (typeof v === "string" && v.trim()) {
      paths.push({ norm: normalizeFsPath(v.trim()), encoded: encodeProjectDir(v.trim()) });
    }
  }
  for (const v of rawProjects || []) {
    if (typeof v === "string" && v.trim()) projects.push(v.trim().toLowerCase());
  }
  return { paths, projects };
}
function loadExclusions() {
  const rawPaths = [];
  const rawProjects = [];
  if (process.env.PIXEL_FACTORY_EXCLUDE_PATHS) {
    for (const part of process.env.PIXEL_FACTORY_EXCLUDE_PATHS.split(path.delimiter)) rawPaths.push(part);
  }
  if (process.env.PIXEL_FACTORY_EXCLUDE_PROJECTS) {
    for (const part of process.env.PIXEL_FACTORY_EXCLUDE_PROJECTS.split(",")) rawProjects.push(part);
  }
  if (privateDir(STATE_DIR)) {
    if (privateFile(EXCLUDE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(EXCLUDE_FILE, "utf8"));
        if (Array.isArray(parsed)) {
          for (const p of parsed) rawPaths.push(p);
        } else if (parsed && typeof parsed === "object") {
          if (Array.isArray(parsed.paths)) for (const p of parsed.paths) rawPaths.push(p);
          if (Array.isArray(parsed.projects)) for (const p of parsed.projects) rawProjects.push(p);
        }
      } catch (err) {
        warn("exclude.json ilegible", err);
      }
    } else if (fs.existsSync(EXCLUDE_FILE)) {
      warn("exclude.json ignorado: debe ser fichero regular del usuario con permisos 0600");
    }
  }
  return compileExclusions(rawPaths, rawProjects);
}
function isExcludedSession(input, exclusions) {
  if (!exclusions || (!exclusions.paths.length && !exclusions.projects.length)) return false;
  const cwdRaw = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : "";
  const cwdNorm = cwdRaw ? normalizeFsPath(cwdRaw) : "";
  const tp = typeof input.transcript_path === "string" ? input.transcript_path : "";
  const projectDirRaw = projectDirFromTranscript(tp);
  const projectDirNorm = CASE_INSENSITIVE_FS ? projectDirRaw.toLowerCase() : projectDirRaw;
  for (const ex of exclusions.paths) {
    if (cwdNorm) {
      if (ex.norm === path.sep || cwdNorm === ex.norm || cwdNorm.startsWith(ex.norm + path.sep)) return true;
    } else if (projectDirNorm && ex.encoded) {
      if (projectDirNorm === ex.encoded || projectDirNorm.startsWith(ex.encoded + "-")) return true;
    }
  }
  const cwdLower = cwdRaw.toLowerCase();
  const dirLower = projectDirRaw.toLowerCase();
  for (const sub of exclusions.projects) {
    if ((cwdLower && cwdLower.includes(sub)) || (dirLower && dirLower.includes(sub))) return true;
  }
  return false;
}

async function main() {
  const raw = await readStdin(1500);
  let input;
  try {
    input = JSON.parse(raw);
  } catch (err) {
    warn("stdin no es JSON", err);
    return;
  }
  if (!input || typeof input !== "object") return;
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (!SESSION_RE.test(sessionId)) return;
  if (isExcludedSession(input, loadExclusions())) return;
  const event = String(input.hook_event_name || "");
  const bridge = await loadBridge();
  if (!bridge) return;
  if (bridge.exclusions && typeof bridge.exclusions === "object") {
    const bridgeEx = compileExclusions(bridge.exclusions.paths, bridge.exclusions.projects);
    if (isExcludedSession(input, bridgeEx)) return;
  }

  const agentId = typeof input.agent_id === "string" && input.agent_id ? input.agent_id : "";
  const target = agentId || "main";
  const isMain = !agentId;

  if (TEXT_MODE) {
    if (event !== "Stop" || !isMain) return;
    // Runs beside the synchronous Stop hook: give it time to deliver queued orders, which make the question moot.
    await new Promise((res) => setTimeout(res, 1500));
    await onTextQuestion(bridge, input, sessionId);
    return;
  }

  switch (event) {
    case "PermissionRequest":
      await onPermissionRequest(bridge, input, sessionId);
      return;
    case "Notification":
      await onNotification(bridge, input, sessionId);
      return;
    case "PreToolUse": {
      // Orders stay queued: they are delivered after the tool (PostToolUse) or at the end of the turn.
      if (!takeInbox(bridge, sessionId, target, isMain, ["stop"]).length) {
        if (input.tool_name === "AskUserQuestion") await onQuestion(bridge, input, sessionId);
        return;
      }
      emit({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: STOP_REASON } });
      await delivered(bridge, sessionId, agentId);
      return;
    }
    case "PostToolUse":
    case "UserPromptSubmit": {
      // A new human prompt means the line is running again, so a stop still queued for the main agent is dropped.
      const kinds = event === "UserPromptSubmit" ? ["command", "stop"] : ["command"];
      const taken = takeInbox(bridge, sessionId, target, isMain, kinds);
      const orders = taken.filter((o) => o.kind === "command");
      if (!orders.length) return;
      emit({ hookSpecificOutput: { hookEventName: event, additionalContext: ordersText(orders) } });
      await delivered(bridge, sessionId, agentId);
      return;
    }
    case "Stop":
    case "SubagentStop": {
      // stop_hook_active guards the queued orders against loops. Text questions are handled by the --text-question run.
      if (input.stop_hook_active === true) return;
      const taken = takeInbox(bridge, sessionId, target, isMain, ["command"]);
      const orders = taken.filter((o) => o.kind === "command");
      if (!orders.length) return;
      emit({ decision: "block", reason: ordersText(orders) });
      await delivered(bridge, sessionId, agentId);
      return;
    }
    default:
      return;
  }
}

const hardStop = setTimeout(() => process.exit(0), (TEXT_MODE ? TEXT_QUESTION_WAIT_MS : Math.max(WAIT_MS, QUESTION_WAIT_MS)) + 4000);
hardStop.unref();
main()
  .catch((err) => warn("fallo inesperado", err))
  .finally(() => {
    process.exitCode = rewake ? REWAKE_EXIT : 0;
  });
