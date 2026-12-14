// Dashboard notices: per-project readiness (from each project's latest finished dry run)
// and system notices (low disk space, thermal warnings).
import fs from "node:fs";
import path from "node:path";
import { JOB_LOGS_DIR } from "./env.mjs";

const SYS_WARN_GB = 15;
const SYS_CRIT_GB = 5;
const WORKSPACE_WARN_GB = 40;

function readTail(file, maxBytes = 64 * 1024) {
  try {
    const stat = fs.statSync(file);
    const fd = fs.openSync(file, "r");
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, stat.size - len);
    fs.closeSync(fd);
    return buf.toString("utf8");
  } catch {
    return "";
  }
}

export function extractNotReadyReason(logText) {
  const lines = String(logText || "").split(/\r?\n/);
  const hit = lines.find((l) => /NOT READY:/.test(l) && !/^\s*echo\b/.test(l));
  return hit ? hit.replace(/^.*NOT READY:\s*/, "").trim() : null;
}

export function computeReadiness(db, projects, { logsDir = JOB_LOGS_DIR } = {}) {
  const jobs = db.listJobs({ status: ["succeeded", "failed"], limit: 300 });
  const out = {};
  for (const p of projects) {
    const lastDry = jobs.find((j) => j.projectId === p.id && j.dryRun);
    if (!lastDry) {
      out[p.id] = { state: "unknown", reason: "No dry run yet — run Dry-Run to check readiness." };
      continue;
    }
    if (lastDry.status === "succeeded") {
      out[p.id] = { state: "ready", checkedAt: lastDry.finishedAt, jobId: lastDry.id };
      continue;
    }
    const reason =
      extractNotReadyReason(readTail(path.join(logsDir, `${lastDry.id}.log`))) ||
      String(lastDry.errorMessage || "Last dry run failed").split(/\r?\n/)[0].slice(0, 240);
    out[p.id] = { state: "not_ready", reason, checkedAt: lastDry.finishedAt, jobId: lastDry.id };
  }
  return out;
}

export function computeSystemNotices(hardware) {
  const notices = [];
  const c = hardware?.disks?.c?.freeGb;
  const e = hardware?.disks?.e?.freeGb;
  if (typeof c === "number" && c < SYS_WARN_GB) {
    notices.push({
      level: c < SYS_CRIT_GB ? "error" : "warn",
      title: `System drive low on space (${c.toFixed(1)} GB free)`,
      detail: "OS updates, temp files and caches may fail if free space drops too low.",
    });
  }
  if (typeof e === "number" && e < WORKSPACE_WARN_GB) {
    notices.push({
      level: "warn",
      title: `Workspace drive low on space (${e.toFixed(1)} GB free)`,
      detail: "Training outputs and GGUF model checkpoints need headroom on the workspace drive.",
    });
  }
  const gpuTemp = hardware?.trainingGpu?.temperatureC;
  if (typeof gpuTemp === "number" && gpuTemp >= 85) {
    notices.push({
      level: "warn",
      title: `Training GPU running hot (${gpuTemp}°C)`,
      detail: "Consider capping GPU power with scripts/set-gpu-power-cap.ps1 to prevent thermal throttling or resets.",
    });
  }
  return notices;
}
