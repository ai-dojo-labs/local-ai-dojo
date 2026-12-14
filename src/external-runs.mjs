// Runs launched outside the scheduler (long detached trainings, J.U.R.Y. Phase 2 sweeps, ...)
// registered in data/external-runs.json so the dashboard shows them and the 3060 reads as busy.
//
// Entry: { id, projectId, title, pid, gpu: "3060"|"2080", logPath, progress: "tqdm",
//          totalModels?, startedAt }
// A run is "active" while its pid is alive. Finished/stopped runs stay visible for 3 days, then disappear
// (and are dropped from the registry).
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./env.mjs";
import { isPidAlive } from "./lock.mjs";

export const EXTERNAL_RUNS_PATH = path.join(DATA_DIR, "external-runs.json");
export const DONE_RETENTION_HOURS = 72;

// fromOffset: where this run's own output starts (logs are appended to across reruns).
function readTail(file, maxBytes = 32 * 1024, fromOffset = 0) {
  try {
    const stat = fs.statSync(file);
    const fd = fs.openSync(file, "r");
    const start = Math.max(stat.size - maxBytes, Math.min(fromOffset || 0, stat.size));
    const len = stat.size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    return { text: buf.toString("utf8"), mtimeMs: stat.mtimeMs };
  } catch {
    return { text: "", mtimeMs: 0 };
  }
}

export function readExternalRuns(file = EXTERNAL_RUNS_PATH) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// tqdm bar lines look like " 12%|█▏ | 45/376 [25:31<3:07:44, 34.04s/it]". Ignore weight-loading bars.
export function parseTqdmProgress(text) {
  const lines = String(text || "").split(/[\r\n]+/).filter((l) => !/Loading weights|Loading checkpoint/i.test(l));
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/(\d+)\/(\d+)\s*\[([\d:]+)<([\d:?]+)/);
    if (m) {
      const done = Number(m[1]);
      const total = Number(m[2]);
      if (!total) continue;
      const remainingSec = /^[\d:]+$/.test(m[4]) ? m[4].split(":").map(Number).reduce((a, b) => a * 60 + b, 0) : null;
      return { percent: (100 * done) / total, label: `${done}/${total} · ${m[4]} left`, remainingSec };
    }
  }
  return null;
}

export function computeExternalRuns({ file = EXTERNAL_RUNS_PATH, pidChecker = isPidAlive, now = Date.now() } = {}) {
  const out = [];
  for (const r of readExternalRuns(file)) {
    // An explicit endedAt wins over the pid check (pids are reused after a reboot).
    const alive = !r.endedAt && pidChecker(r.pid);
    const { text, mtimeMs } = r.logPath ? readTail(r.logPath, 32 * 1024, r.logOffset) : { text: "", mtimeMs: 0 };
    const endedMs = Date.parse(r.endedAt || "") || mtimeMs || 0;
    if (!alive && now - endedMs > DONE_RETENTION_HOURS * 3600_000) continue;
    let progress = null;
    if (alive) {
      progress = r.progress === "tqdm" ? parseTqdmProgress(text) : null;
    }
    // The process is gone without a recorded outcome, but its progress bar never reached the end:
    // it died (crash, reboot, kill), it did not finish.
    let incomplete = null;
    if (!alive && !r.outcome && r.exitCode == null && r.progress === "tqdm") {
      const last = parseTqdmProgress(text);
      if (last && last.percent < 100) incomplete = last.label.split(" · ")[0];
    }
    out.push({ ...r, alive, progress, incomplete, endedAt: alive ? null : new Date(endedMs).toISOString(), estimatedEnd: estimateEnd(r, alive, progress, now) });
  }
  return out;
}

// Best guess of when the whole run finishes. tqdm runs: now + remaining + tailMinutes (post-steps such as
// merge/register/eval). Model sweeps: elapsed per finished model. Fallback: startedAt + estimatedMinutes.
function estimateEnd(r, alive, progress, now) {
  if (!alive) return null;
  const tail = Number(r.tailMinutes || 0) * 60_000;
  const started = Date.parse(r.startedAt || "") || now;
  if (progress?.remainingSec != null) return new Date(now + progress.remainingSec * 1000 + tail).toISOString();
  if (r.estimatedMinutes) return new Date(Math.max(now + 5 * 60_000, started + r.estimatedMinutes * 60_000)).toISOString();
  return null;
}

function fmtLocal(isoStr) {
  const t = Date.parse(isoStr || "");
  if (Number.isNaN(t)) return String(isoStr || "");
  const d = new Date(t);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const failed = (r) => r.outcome === "failed" || r.outcome === "stopped" || !!r.incomplete || (r.exitCode != null && r.exitCode !== 0);
const tookMin = (r) => {
  const a = Date.parse(r.startedAt || "");
  const b = Date.parse(r.endedAt || "");
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? Math.round((b - a) / 60_000) : null;
};

// Drop registry entries that ended more than DONE_RETENTION_HOURS ago (keeps the file small).
export function pruneExternalRuns({ file = EXTERNAL_RUNS_PATH, now = Date.now() } = {}) {
  const runs = readExternalRuns(file);
  const keep = runs.filter((r) => !r.endedAt || now - Date.parse(r.endedAt) <= DONE_RETENTION_HOURS * 3600_000);
  if (keep.length !== runs.length) fs.writeFileSync(file, JSON.stringify(keep, null, 2));
  return runs.length - keep.length;
}

export function externalRunNotices(runs) {
  return runs.map((r) => ({
    level: r.alive ? "info" : failed(r) ? "warn" : "ok",
    running: !!r.alive,
    runId: r.id,
    title: r.alive ? `${r.title} — running on RTX ${r.gpu}` : `${r.title} — ${failed(r) ? "stopped" : "finished"}`,
    detail: r.alive
      ? `Started ${fmtLocal(r.startedAt)} · pid ${r.pid}`
      : [
          r.outcomeNote ||
            `${failed(r) ? "Ended" : "Finished"} ${fmtLocal(r.endedAt)}${r.incomplete ? ` at ${r.incomplete} (process gone before the end)` : ""}${tookMin(r) != null ? ` · took ${tookMin(r)} min` : ""}`,
          `clears ${fmtLocal(new Date(Date.parse(r.endedAt) + DONE_RETENTION_HOURS * 3600_000).toISOString())}`,
        ].join(" · "),
    ...(r.alive ? { progress: r.progress || { percent: 0, label: "starting…" } } : {}),
  }));
}

export function updateExternalRun(id, patch, file = EXTERNAL_RUNS_PATH) {
  const runs = readExternalRuns(file);
  const r = runs.find((x) => x.id === id);
  if (!r) return null;
  Object.assign(r, patch);
  fs.writeFileSync(file, JSON.stringify(runs, null, 2));
  return r;
}

// Last lines of a run's log; tqdm redraws with \r, so keep only the final state of each line.
export function readRunLog(r, tail = 200) {
  if (!r?.logPath) return "";
  const { text } = readTail(r.logPath, 256 * 1024);
  const lines = text.split("\n").map((l) => {
    const parts = l.split("\r").filter((p) => p.trim());
    return (parts[parts.length - 1] || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  });
  return lines.filter((l) => l.trim()).slice(-tail).join("\n");
}
