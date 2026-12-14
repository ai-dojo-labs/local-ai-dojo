// Calendar of training-center activity: what ran, what is running, and what comes next (with estimated
// times). Sources: finished/running/queued scheduler jobs, external runs (data/external-runs.json),
// weekly/daily project schedule slots, and planned pipeline steps (data/planned-activities.json).
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./env.mjs";

export const PLANNED_PATH = path.join(DATA_DIR, "planned-activities.json");

const MIN = 60_000;
const DEFAULT_MINUTES = { train: 180, eval_only: 15, dry: 5 };
const UPCOMING = new Set(["running", "queued", "scheduled", "planned"]);

export function readPlanned(file = PLANNED_PATH) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export const DURATIONS_PATH = path.join(DATA_DIR, "run-durations.json");

// "grpo-v2" and "grpo-v3" are the same kind of step: drop version tags.
export function runKind(id = "") {
  return String(id).replace(/-[vr]\d+(?=-|$)/g, "");
}

// Real durations of finished external steps, appended by the alert monitor ({ kind, minutes, at }).
export function readDurations(file = DURATIONS_PATH) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
export function recordDuration(id, minutes, file = DURATIONS_PATH) {
  if (!(minutes >= 1)) return;
  const list = readDurations(file);
  list.push({ kind: runKind(id), id, minutes: Math.round(minutes), at: new Date().toISOString() });
  fs.writeFileSync(file, JSON.stringify(list.slice(-500), null, 2));
}
// Median of the last 5 real runs of this kind, or null if none.
export function learnedMinutes(kind, durations) {
  const xs = durations.filter((d) => d.kind === kind).slice(-5).map((d) => d.minutes).sort((a, b) => a - b);
  return xs.length ? xs[Math.floor(xs.length / 2)] : null;
}

const iso = (ms) => new Date(ms).toISOString();
const categoryForMode = (mode) => (mode === "eval_only" ? "evaluation" : "training");
const modeLabel = (job) => (job.dryRun ? "Dry run" : job.mode === "eval_only" ? "Evaluation" : "Training run");

// Typical duration per project+mode from real (non-dry, >= 5 min) finished runs; defaults otherwise.
export function durationModel(jobs) {
  const acc = new Map();
  for (const j of jobs) {
    if (j.dryRun || j.status !== "succeeded" || !j.startedAt || !j.finishedAt) continue;
    const m = (Date.parse(j.finishedAt) - Date.parse(j.startedAt)) / MIN;
    if (!(m >= 5)) continue;
    const k = `${j.projectId}:${j.mode}`;
    const a = acc.get(k) || [];
    a.push(m);
    acc.set(k, a);
  }
  return (projectId, mode, dryRun) => {
    if (dryRun) return DEFAULT_MINUTES.dry;
    const a = acc.get(`${projectId}:${mode}`);
    if (a?.length) return Math.round(a.reduce((s, v) => s + v, 0) / a.length);
    return DEFAULT_MINUTES[mode] ?? 60;
  };
}

// Next slot occurrences of a project schedule inside [fromMs, toMs).
export function scheduleOccurrences(schedule, fromMs, toMs) {
  if (!schedule || !["daily", "weekly"].includes(schedule.mode)) return [];
  const out = [];
  const d = new Date(fromMs);
  d.setHours(Number(schedule.hour ?? 3), Number(schedule.minute ?? 0), 0, 0);
  if (d.getTime() < fromMs) d.setDate(d.getDate() + 1);
  for (; d.getTime() < toMs; d.setDate(d.getDate() + 1)) {
    if (schedule.mode === "weekly" && d.getDay() !== Number(schedule.dayOfWeek ?? 0)) continue;
    out.push(d.getTime());
  }
  return out;
}

export function buildCalendar({
  jobs = [],
  projects = [],
  orderedQueue = [],
  externalRuns = [],
  planned = [],
  durations = [],
  now = Date.now(),
  fromMs,
  toMs,
} = {}) {
  const start0 = new Date(now);
  start0.setHours(0, 0, 0, 0);
  fromMs ??= start0.getTime() - 7 * 24 * 60 * MIN;
  toMs ??= start0.getTime() + 15 * 24 * 60 * MIN;
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const dur = durationModel(jobs);
  const events = [];
  const push = (e) => {
    const s = Date.parse(e.start);
    const en = Date.parse(e.end);
    if (en >= fromMs && s < toMs) events.push({ projectName: names.get(e.projectId) || e.projectId || null, ...e });
  };

  // 1) Scheduler jobs: finished and running.
  let gpuFreeAt = now; // when the RTX 3060 becomes free for queued work
  for (const j of jobs) {
    if (!j.startedAt) continue;
    const s = Date.parse(j.startedAt);
    const minutes = dur(j.projectId, j.mode, j.dryRun);
    if (j.status === "running") {
      const end = Math.max(now + 5 * MIN, s + minutes * MIN);
      gpuFreeAt = Math.max(gpuFreeAt, end);
      push({ id: `job-${j.id}`, title: modeLabel(j), projectId: j.projectId, category: categoryForMode(j.mode), status: "running", start: iso(s), end: iso(end), estimated: true, gpu: "3060", detail: j.stage ? `Stage: ${j.stage}` : "" });
    } else if (j.finishedAt) {
      const status = j.status === "succeeded" ? "done" : j.status === "cancelled" ? "cancelled" : "failed";
      push({ id: `job-${j.id}`, title: modeLabel(j), projectId: j.projectId, category: categoryForMode(j.mode), status, start: iso(s), end: iso(Date.parse(j.finishedAt)), estimated: false, gpu: "3060", detail: j.status === "failed" ? String(j.errorMessage || "").split("\n")[0].slice(0, 160) : "" });
    }
  }

  // 2) External runs (started outside the scheduler).
  const depEnd = new Map();
  for (const r of externalRuns) {
    const s = Date.parse(r.startedAt || "") || now;
    if (r.alive) {
      const end = Date.parse(r.estimatedEnd || "") || now + 60 * MIN;
      depEnd.set(r.id, end);
      if (r.gpu === "3060") gpuFreeAt = Math.max(gpuFreeAt, end);
      push({ id: `ext-${r.id}`, title: r.title, projectId: r.projectId, category: r.category || "training", status: "running", start: iso(s), end: iso(end), estimated: true, gpu: r.gpu, detail: r.progress?.label || "", percent: r.progress?.percent ?? null });
    } else {
      const end = Date.parse(r.endedAt || "") || now;
      depEnd.set(r.id, end);
      push({ id: `ext-${r.id}`, title: r.title, projectId: r.projectId, category: r.category || "training", status: r.outcome === "failed" ? "failed" : "done", start: iso(s), end: iso(end), estimated: false, gpu: r.gpu, detail: r.outcomeNote || "Finished" });
    }
  }

  // 3) Queue: runs one at a time on the training GPU once it is free.
  let cursor = gpuFreeAt;
  for (const j of orderedQueue) {
    const minutes = dur(j.projectId, j.mode, j.dryRun);
    push({ id: `job-${j.id}`, title: modeLabel(j), projectId: j.projectId, category: categoryForMode(j.mode), status: "queued", start: iso(cursor), end: iso(cursor + minutes * MIN), estimated: true, gpu: "3060", detail: "Waiting for the RTX 3060" });
    cursor += minutes * MIN;
  }

  // 5) Planned pipeline steps (dependencies resolve to the end of the run/step they wait for).
  const pending = planned.filter((p) => p.status !== "done" && p.status !== "cancelled");
  // A finished/failed run that shares an id with a still-pending step (a re-run) must not count as that step.
  for (const p of pending) if (!externalRuns.some((r) => r.id === p.id && r.alive)) depEnd.delete(p.id);
  for (let pass = 0; pass < pending.length + 1; pass++) {
    for (const p of pending) {
      if (depEnd.has(p.id)) continue;
      const deps = [].concat(p.after || []);
      // A dependency is resolved once its end is known; unknown ids (not a run or pending step) are ignored.
      const known = (d) => pending.some((q) => q.id === d) || externalRuns.some((r) => r.id === d);
      if (!deps.every((d) => depEnd.has(d) || !known(d))) continue;
      const depMax = Math.max(now, ...deps.map((d) => depEnd.get(d) ?? now), Date.parse(p.start || "") || 0);
      const learned = learnedMinutes(p.kind || runKind(p.id), durations);
      const end = depMax + Number(learned ?? p.estimatedMinutes ?? 60) * MIN;
      depEnd.set(p.id, end);
      push({ id: `plan-${p.id}`, title: p.title, projectId: p.projectId, category: p.category || "training", status: "planned", start: iso(depMax), end: iso(end), estimated: true, gpu: p.gpu || null, detail: [p.detail || (deps.length ? "Starts after the previous step finishes" : ""), learned ? `Time learned from past runs (~${learned} min)` : ""].filter(Boolean).join(" · ") });
    }
  }

  // 6) Recurring schedule slots.
  for (const p of projects) {
    if (!p.enabled) continue;
    const hist = dur(p.id, "train", false);
    const slotMinutes = hist === DEFAULT_MINUTES.train ? 60 : hist; // no real history yet: most slots skip quickly
    for (const t of scheduleOccurrences(p.schedule, Math.max(fromMs, now), toMs)) {
      push({ id: `sched-${p.id}-${t}`, title: `${p.schedule.mode === "daily" ? "Daily" : "Weekly"} training slot`, projectId: p.id, category: "training", status: "scheduled", start: iso(t), end: iso(t + slotMinutes * MIN), estimated: true, gpu: "3060", detail: "Trains only if there's new data since the last run; waits if the GPU is busy" });
    }
  }

  events.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const upcoming = events
    .filter((e) => UPCOMING.has(e.status) && Date.parse(e.end) > now)
    .sort((a, b) => (b.status === "running") - (a.status === "running") || Date.parse(a.start) - Date.parse(b.start))
    .slice(0, 8);
  return { ok: true, now: iso(now), from: iso(fromMs), to: iso(toMs), events, upcoming };
}
