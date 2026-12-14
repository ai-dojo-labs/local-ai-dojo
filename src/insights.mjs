// Read-only insights for the dashboard: assistant scorecard, optional bot status, system health,
// storage cleanup candidates and backup status. Everything here is cached and cheap to call.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { CENTER_ROOT, DATA_DIR, loadProjectsConfig } from "./env.mjs";

export const FOCUS_ROOT = process.env.ASSISTANT_TRAIN_ROOT || path.join(CENTER_ROOT, "runs", "chat-assistant");
export const FOCUS_RUNS = path.join(FOCUS_ROOT, "runs");
export const BOT_ROOT = process.env.ASSISTANT_BOT_ROOT || "";
export const BACKUP_STATE_PATH = path.join(DATA_DIR, "backup-state.json");
const DEFAULT_CHAMPION = "qwen3:8b";

const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};

// Eval scripts print one JSON object to stdout; a file may carry log noise before it.
export function readEvalJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  const start = text.lastIndexOf("\n{");
  if (start >= 0) {
    try {
      return JSON.parse(text.slice(start + 1));
    } catch {}
  }
  return null;
}

function cached(ttlMs, fn) {
  let at = 0;
  let value;
  let pending = null;
  return async (force = false) => {
    if (!force && value !== undefined && Date.now() - at < ttlMs) return value;
    if (pending) return pending;
    pending = Promise.resolve()
      .then(fn)
      .then((v) => {
        value = v;
        at = Date.now();
        return v;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}

function run(cmd, args, { timeout = 20000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve(err && !stdout ? "" : String(stdout || ""));
    });
  });
}
const powershell = (script, opts) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], opts);

// ---------------------------------------------------------------- Assistant scorecard

function listEvalFiles(runsDir) {
  const files = [];
  const add = (f) => fs.existsSync(f) && files.push(f);
  try {
    for (const f of fs.readdirSync(path.join(runsDir, "memory-baseline-v2"))) {
      if (f.endsWith(".json")) files.push(path.join(runsDir, "memory-baseline-v2", f));
    }
  } catch {}
  add(path.join(runsDir, "task-eval-appprompt-qwen35.json"));
  let entries = [];
  try {
    entries = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch {}
  for (const ent of entries) {
    if (!ent.isDirectory() || !/^v\d+$/.test(ent.name)) continue;
    const dir = path.join(runsDir, ent.name);
    for (const f of fs.readdirSync(dir)) {
      if (/^(memory|task)-eval.*\.json$/.test(f)) files.push(path.join(dir, f));
    }
  }
  return files;
}

function modelLabel(model) {
  const m = /^(?:chat-assistant|assistant):v(\d+)$/.exec(model);
  if (m) return { label: `Assistant v${m[1]}`, kind: "assistant", version: Number(m[1]) };
  return { label: model.replace(/:latest$/, ""), kind: "base", version: 0 };
}

export function buildAssistantScorecard({ runsDir = FOCUS_RUNS, stateFile = path.join(FOCUS_ROOT, "state.json"), botModel = null } = {}) {
  const rows = new Map();
  const row = (model) => {
    if (!rows.has(model)) rows.set(model, { model, ...modelLabel(model), memory: null, task: null, speed: null });
    return rows.get(model);
  };
  for (const file of listEvalFiles(runsDir)) {
    const j = readEvalJson(file);
    if (!j?.model) continue;
    const r = row(j.model);
    const at = j.evaluatedAt || null;
    if (typeof j.memoryAccuracy === "number") {
      if (!r.memory || (at && at > r.memory.evaluatedAt)) {
        r.memory = { accuracy: j.memoryAccuracy, passed: j.passedCount, total: j.totalCases, byCategory: j.byCategory || {}, evaluatedAt: at };
        if (j.speed) r.speed = { ...j.speed, evaluatedAt: at };
      }
    } else if (typeof j.avgScore === "number") {
      if (!r.task || (at && at > r.task.evaluatedAt)) {
        r.task = { score: j.avgScore, passed: j.passedCount, total: j.totalCases, evaluatedAt: at };
      }
    }
  }
  const st = readJson(stateFile, {}) || {};
  const champion = st.championModel || DEFAULT_CHAMPION;
  const list = [...rows.values()].map((r) => ({
    ...r,
    isChampion: r.model === champion,
    isLive: Boolean(botModel && r.model === botModel),
  }));
  list.sort((a, b) => (b.kind === "assistant") - (a.kind === "assistant") || b.version - a.version || (b.memory?.accuracy ?? -1) - (a.memory?.accuracy ?? -1));
  const best = (fn) => list.reduce((acc, r) => (fn(r) != null && (acc == null || fn(r) > fn(acc)) ? r : acc), null)?.model || null;
  return {
    ok: true,
    champion,
    botModel,
    leaders: {
      memory: best((r) => r.memory?.accuracy),
      task: best((r) => r.task?.score),
      speed: best((r) => (r.speed?.p50LatencyMs ? -r.speed.p50LatencyMs : null)),
    },
    rows: list,
  };
}

// ---------------------------------------------------------------- Bot status

function readBotEnv(root = BOT_ROOT) {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(root, ".env"), "utf8").split(/\r?\n/)) {
      const m = /^(OLLAMA_BASE_URL|OLLAMA_MODEL|SEARXNG_URL)=(.*)$/.exec(line.trim());
      if (m) out[m[1]] = m[2].trim();
    }
  } catch {}
  return out;
}

export function botChatStats(dbFile = path.join(BOT_ROOT, "data", "assistant.db"), now = Date.now()) {
  if (!fs.existsSync(dbFile)) return null;
  let db;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const rows = db.prepare("SELECT role, created_at FROM chat_history ORDER BY id DESC LIMIT 200").all();
    const tasks = db.prepare("SELECT COUNT(*) AS n FROM tasks").get()?.n ?? null;
    const memories = db.prepare("SELECT COUNT(*) AS n FROM memories").get()?.n ?? null;
    const asc = rows.reverse();
    const latencies = [];
    for (let i = 1; i < asc.length; i++) {
      if (asc[i].role === "assistant" && asc[i - 1].role === "user") {
        const d = Date.parse(asc[i].created_at) - Date.parse(asc[i - 1].created_at);
        if (d >= 0 && d < 15 * 60_000) latencies.push(d);
      }
    }
    const recent = latencies.slice(-20).sort((a, b) => a - b);
    const lastUser = [...asc].reverse().find((r) => r.role === "user");
    const lastBot = [...asc].reverse().find((r) => r.role === "assistant");
    const dayAgo = now - 86_400_000;
    return {
      lastUserAt: lastUser ? new Date(Date.parse(lastUser.created_at)).toISOString() : null,
      lastReplyAt: lastBot ? new Date(Date.parse(lastBot.created_at)).toISOString() : null,
      messages24h: asc.filter((r) => Date.parse(r.created_at) >= dayAgo).length,
      replyP50Ms: recent.length ? recent[Math.floor(recent.length / 2)] : null,
      replyMaxMs: recent.length ? recent[recent.length - 1] : null,
      sampleSize: recent.length,
      openTasks: tasks,
      memories,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export const getAssistantBotStatus = cached(30_000, async () => {
  const env = readBotEnv();
  const base = env.OLLAMA_BASE_URL || "http://localhost:11435";
  const model = env.OLLAMA_MODEL || null;
  let ollamaOk = false;
  let loaded = [];
  try {
    const r = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    ollamaOk = true;
    loaded = (j.models || []).map((m) => m.name);
  } catch {}
  // Optional web search endpoint (SearXNG) configured via SEARXNG_URL.
  const searchUrl = (env.SEARXNG_URL || process.env.SEARXNG_URL || "").replace(/\/$/, "");
  let searchOk = null;
  if (searchUrl) {
    try {
      searchOk = (await fetch(`${searchUrl}/healthz`, { signal: AbortSignal.timeout(5000) })).ok;
    } catch {
      searchOk = false;
    }
  }
  let heartbeatAgeSec = null;
  try {
    heartbeatAgeSec = Math.round((Date.now() - fs.statSync(path.join(BOT_ROOT, "data", "bot.log")).mtimeMs) / 1000);
  } catch {}
  const chat = botChatStats();
  // The bot's reminder job logs every minute, so a fresh bot.log means the process is alive.
  const botAlive = heartbeatAgeSec != null && heartbeatAgeSec < 5 * 60;
  const state = !botAlive ? "down" : !ollamaOk ? "degraded" : "online";
  return {
    ok: true,
    state,
    model,
    ollamaUrl: base,
    ollamaOk,
    modelLoaded: model ? loaded.includes(model) : false,
    searchUrl: searchUrl || null,
    searchOk,
    heartbeatAgeSec,
    ...(chat || {}),
  };
});

// ---------------------------------------------------------------- System health

export function parseTypeperf(csv) {
  const lines = csv.split(/\r?\n/).filter((l) => l.startsWith('"'));
  if (lines.length < 2) return null;
  const vals = lines[lines.length - 1].split('","').map((v) => v.replace(/"/g, ""));
  const num = (i) => (Number.isFinite(Number(vals[i])) ? Number(vals[i]) : null);
  return { readBps: num(1), writeBps: num(2), idlePct: num(3), queue: num(4) };
}

const diskSamples = [];
export async function sampleDisk() {
  const out = await run("typeperf", [
    "\\PhysicalDisk(_Total)\\Disk Read Bytes/sec",
    "\\PhysicalDisk(_Total)\\Disk Write Bytes/sec",
    "\\PhysicalDisk(_Total)\\% Idle Time",
    "\\PhysicalDisk(_Total)\\Current Disk Queue Length",
    "-sc",
    "2",
  ]);
  const s = parseTypeperf(out);
  if (!s) return null;
  diskSamples.push({ at: new Date().toISOString(), ...s, busyPct: s.idlePct == null ? null : Math.max(0, Math.min(100, 100 - s.idlePct)) });
  while (diskSamples.length > 120) diskSamples.shift();
  return s;
}

// One crash logs both Event 41 and 6008 within minutes of each other: count it once.
export function dedupeTimes(times, windowMs = 10 * 60_000) {
  const sorted = [...times].sort();
  const out = [];
  for (const t of sorted) if (!out.length || Date.parse(t) - Date.parse(out[out.length - 1]) > windowMs) out.push(t);
  return out.reverse();
}

// Crash history and disk bus are slow to query; refresh every 10 minutes.
export const getCrashHistory = cached(10 * 60_000, async () => {
  const script = `
$ErrorActionPreference='SilentlyContinue'
$since=(Get-Date).AddDays(-14)
$ev=Get-WinEvent -FilterHashtable @{LogName='System';Id=41,6008,1001;StartTime=$since} | ? { $_.Id -ne 1001 -or $_.ProviderName -match 'WER-SystemErrorReporting|BugCheck' }
$tdr=Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='nvlddmkm';StartTime=$since}
$boot=(Get-CimInstance Win32_OperatingSystem).LastBootUpTime
$bus=(Get-PhysicalDisk | ? { $_.DeviceId -eq ((Get-Partition -DriveLetter C).DiskNumber) }).BusType
[pscustomobject]@{
  boot=$boot.ToUniversalTime().ToString('o')
  bus="$bus"
  events=@($ev | % { [pscustomobject]@{ id=$_.Id; at=$_.TimeCreated.ToUniversalTime().ToString('o'); msg=($_.Message -split "\`n")[0] } })
  tdr=@($tdr | % { [pscustomobject]@{ id=$_.Id; at=$_.TimeCreated.ToUniversalTime().ToString('o') } })
} | ConvertTo-Json -Depth 4 -Compress`;
  const out = await powershell(script, { timeout: 45000 });
  try {
    const j = JSON.parse(out.trim());
    const events = [].concat(j.events || []);
    const bugchecks = events.filter((e) => e.id === 1001).map((e) => ({ at: e.at, code: /0x[0-9a-f]+/i.exec(e.msg || "")?.[0] || null }));
    return {
      lastBootAt: j.boot,
      systemDiskBus: j.bus || null,
      unexpectedShutdowns: dedupeTimes(events.filter((e) => e.id === 41 || e.id === 6008).map((e) => e.at)),
      bugchecks,
      gpuDriverResets: [].concat(j.tdr || []).map((e) => e.at),
    };
  } catch {
    return { lastBootAt: null, systemDiskBus: null, unexpectedShutdowns: [], bugchecks: [], gpuDriverResets: [] };
  }
});

export function tempHistory(db, hours = 24, points = 96) {
  let rows = [];
  try {
    const since = Date.now() - hours * 3600_000;
    rows = (db?.listTelemetry?.(hours * 60 + 10) || []).filter((r) => Date.parse(r.created_at) >= since).reverse();
  } catch {
    return [];
  }
  if (!rows.length) return [];
  if (rows.length <= points) return rows.map((r) => ({ at: r.created_at, t0: r.gpu0_temp_c, u0: r.gpu0_util, u1: r.gpu1_util }));
  const step = rows.length / points;
  const out = [];
  for (let i = 0; i < points; i++) {
    const chunk = rows.slice(Math.floor(i * step), Math.floor((i + 1) * step));
    const max = (k) => chunk.reduce((m, r) => (r[k] != null && (m == null || r[k] > m) ? r[k] : m), null);
    out.push({ at: chunk[0].created_at, t0: max("gpu0_temp_c"), u0: max("gpu0_util"), u1: max("gpu1_util") });
  }
  return out;
}

function getCheckpointRoots() {
  const fromProjects = loadProjectsConfig()
    .map((p) => p.paths?.outputsDir)
    .filter(Boolean);
  return [...new Set([FOCUS_RUNS, ...fromProjects])];
}
export function newestCheckpoint(roots = getCheckpointRoots()) {
  let best = null;
  const visit = (dir, depth) => {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (/^checkpoint-\d+$/.test(e.name)) {
        try {
          const m = fs.statSync(full).mtimeMs;
          if (!best || m > best.mtimeMs) best = { path: full.replaceAll("\\", "/"), mtimeMs: m };
        } catch {}
      } else if (depth < 2) visit(full, depth + 1);
    }
  };
  for (const r of roots) visit(r, 0);
  return best ? { path: best.path, at: new Date(best.mtimeMs).toISOString() } : null;
}

export async function getSystemHealth({ db, externalRuns = [], hardware = null } = {}) {
  const crash = await getCrashHistory();
  const trainingActive = externalRuns.some((r) => r.alive && r.category === "training");
  return {
    ok: true,
    disk: { latest: diskSamples[diskSamples.length - 1] || null, samples: diskSamples.slice(-60) },
    crash,
    temps: tempHistory(db),
    gpus: hardware?.gpus || null,
    checkpoint: { trainingActive, newest: newestCheckpoint() },
  };
}

// ---------------------------------------------------------------- Storage cleanup

function dirSize(p, limitMs = 8000) {
  const t0 = Date.now();
  let total = 0;
  const stack = [p];
  while (stack.length) {
    if (Date.now() - t0 > limitMs) break;
    const cur = stack.pop();
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      total += st.size;
      continue;
    }
    let ents = [];
    try {
      ents = fs.readdirSync(cur);
    } catch {}
    for (const e of ents) stack.push(path.join(cur, e));
  }
  return total;
}

// Paths that must never be offered for deletion (live models, datasets, champions).
export function protectedPaths({ externalRuns = [], scorecard = null } = {}) {
  const keep = [path.join(FOCUS_ROOT, "datasets"), path.join(FOCUS_RUNS, "v1", "sft-adapter")];
  for (const r of externalRuns) if (r.alive && r.logPath) keep.push(path.dirname(r.logPath));
  const champ = scorecard?.champion && /^(?:chat-assistant|assistant):v(\d+)$/.exec(scorecard.champion);
  if (champ) keep.push(path.join(FOCUS_RUNS, `v${champ[1]}`, "sft-adapter"), path.join(FOCUS_RUNS, `v${champ[1]}`, "rl-adapter"));
  return keep.map((p) => path.resolve(p).toLowerCase());
}

export function classifyCandidate(name, full, isDir) {
  if (/-f16\.gguf$/i.test(name)) return { kind: "f16-gguf", why: "Full-precision export; only needed while building the Q4 model" };
  if (/\.gguf$/i.test(name)) return { kind: "gguf", why: "Copy of a model already registered in Ollama" };
  if (isDir && name === "merged") return { kind: "merged", why: "Merged full weights; rebuilt from the adapter when needed" };
  if (isDir && /^checkpoint-\d+$/.test(name)) return { kind: "checkpoint", why: "Mid-training checkpoint of a finished run" };
  if (isDir && /aborted|dry-run|-dry$|^dry/i.test(name)) return { kind: "aborted", why: "Aborted or dry-run output" };
  return null;
}

let cleanupScan = null;
export function scanCleanup({ externalRuns = [], scorecard = null, roots = CHECKPOINT_ROOTS, minBytes = 200 * 1024 ** 2 } = {}) {
  const keep = protectedPaths({ externalRuns, scorecard });
  const isKept = (p) => {
    const r = path.resolve(p).toLowerCase();
    return keep.some((k) => r === k || r.startsWith(k + path.sep) || k.startsWith(r + path.sep));
  };
  const items = [];
  const visit = (dir, depth) => {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      const c = classifyCandidate(e.name, full, e.isDirectory());
      if (c) {
        if (isKept(full)) continue;
        let bytes = 0;
        let mtime = 0;
        try {
          const st = fs.statSync(full);
          mtime = st.mtimeMs;
          bytes = e.isDirectory() ? dirSize(full) : st.size;
        } catch {}
        if (bytes >= minBytes) {
          items.push({ id: Buffer.from(full).toString("base64url"), path: full.replaceAll("\\", "/"), bytes, modifiedAt: new Date(mtime).toISOString(), ...c });
        }
      } else if (e.isDirectory() && depth < 2) visit(full, depth + 1);
    }
  };
  for (const r of roots) visit(r, 0);
  items.sort((a, b) => b.bytes - a.bytes);
  cleanupScan = { scannedAt: new Date().toISOString(), items, totalBytes: items.reduce((s, i) => s + i.bytes, 0) };
  return cleanupScan;
}
export const lastCleanupScan = () => cleanupScan;

export function deleteCleanupItem(id, { externalRuns = [], scorecard = null } = {}) {
  const item = cleanupScan?.items.find((i) => i.id === id);
  if (!item) return { ok: false, error: "Not in the latest scan — scan again first." };
  const keep = protectedPaths({ externalRuns, scorecard });
  const r = path.resolve(item.path).toLowerCase();
  if (keep.some((k) => r === k || r.startsWith(k + path.sep) || k.startsWith(r + path.sep))) {
    return { ok: false, error: "This path is in use or protected." };
  }
  fs.rmSync(item.path, { recursive: true, force: true });
  cleanupScan.items = cleanupScan.items.filter((i) => i.id !== id);
  cleanupScan.totalBytes -= item.bytes;
  return { ok: true, freedBytes: item.bytes, path: item.path };
}

export function getBackupStatus(file = BACKUP_STATE_PATH) {
  const s = readJson(file, null);
  return s ? { ok: true, ...s } : { ok: true, lastRunAt: null, lastOkAt: null, target: null };
}
