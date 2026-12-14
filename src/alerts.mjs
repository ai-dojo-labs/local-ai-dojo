// Watches the machine and posts Slack alerts on changes that matter:
// external run started / finished / failed, a new champion promotion, an unexpected restart,
// a GPU running hot, and the data disk filling up. State persists so restarts don't re-alert.
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./env.mjs";
import { computeExternalRuns, pruneExternalRuns } from "./external-runs.mjs";
import { getCrashHistory, FOCUS_ROOT } from "./insights.mjs";
import { recordDuration } from "./calendar.mjs";

export const ALERT_STATE_PATH = path.join(DATA_DIR, "alerts-state.json");
const FRESH_START_MS = 15 * 60_000;

function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { runs: {}, champion: null, lastBootAt: null, hotSince: {}, cooldowns: {} };
  }
}
function saveState(file, st) {
  try {
    fs.writeFileSync(file, JSON.stringify(st, null, 2));
  } catch {}
}

function tailError(logPath) {
  try {
    const fd = fs.openSync(logPath, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const lines = buf.toString("utf8").split(/\r?\n|\r/).filter((l) => /Error|Traceback|exception|failed/i.test(l));
    return lines.slice(-2).join("\n").slice(0, 600) || null;
  } catch {
    return null;
  }
}

const durMin = (r) => {
  const a = Date.parse(r.startedAt);
  const b = r.endedAt ? Date.parse(r.endedAt) : Date.now();
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, Math.round((b - a) / 60000)) : null;
};

// Pure: decide which alerts a new observation produces. Returns { alerts, state }.
export function evaluateAlerts(prev, obs, { now = Date.now(), gpuHotC = 85, hotMinutes = 3, diskFreePct = 8 } = {}) {
  const st = JSON.parse(JSON.stringify(prev));
  st.runs ||= {};
  st.hotSince ||= {};
  st.cooldowns ||= {};
  const alerts = [];
  const cool = (key, ms) => {
    if (st.cooldowns[key] && now - st.cooldowns[key] < ms) return false;
    st.cooldowns[key] = now;
    return true;
  };

  for (const r of obs.externalRuns || []) {
    // quiet runs (e.g. the research model the supervisor starts/stops many times a day) show on the dashboard only
    if (r.quiet) continue;
    // No exit code but the machine rebooted after it started: the crash/restart killed it.
    const bootMs = Date.parse(obs.crash?.lastBootAt || "");
    const killedByReboot = !r.alive && !r.outcome && r.exitCode == null && bootMs > Date.parse(r.startedAt || "");
    const status = r.alive ? "running" : r.outcome === "failed" || r.outcome === "stopped" ? r.outcome : r.exitCode || killedByReboot ? "failed" : "done";
    const before = st.runs[r.id];
    const key = `${r.startedAt}`;
    if (!before || before.key !== key) {
      if (status === "running" && now - Date.parse(r.startedAt) < FRESH_START_MS) {
        alerts.push({ type: "run_started", run: r });
      }
    } else if (before.status === "running" && status !== "running") {
      alerts.push({ type: status === "done" ? "run_finished" : "run_failed", run: { ...r, status, ...(killedByReboot ? { outcomeNote: "Interrupted when the desktop restarted." } : {}) } });
    }
    st.runs[r.id] = { key, status };
  }

  if (obs.champion) {
    if (st.champion && st.champion !== obs.champion) alerts.push({ type: "promotion", from: st.champion, to: obs.champion });
    st.champion = obs.champion;
  }

  if (obs.crash?.lastBootAt) {
    if (st.lastBootAt && st.lastBootAt !== obs.crash.lastBootAt) {
      const boot = Date.parse(obs.crash.lastBootAt);
      const crashed = (obs.crash.unexpectedShutdowns || []).some((t) => Math.abs(Date.parse(t) - boot) < 30 * 60_000);
      alerts.push({ type: crashed ? "unexpected_restart" : "restart", bootAt: obs.crash.lastBootAt, bugcheck: obs.crash.bugchecks?.[0]?.code || null });
    }
    st.lastBootAt = obs.crash.lastBootAt;
  }

  for (const g of obs.gpus || []) {
    const id = g.name || String(g.index);
    if (typeof g.temperatureC === "number" && g.temperatureC >= gpuHotC) {
      st.hotSince[id] ||= now;
      if (now - st.hotSince[id] >= hotMinutes * 60_000 && cool(`hot:${id}`, 30 * 60_000)) {
        alerts.push({ type: "gpu_hot", gpu: id, temperatureC: g.temperatureC });
      }
    } else {
      delete st.hotSince[id];
    }
  }

  for (const d of obs.disks || []) {
    if (d.totalGb > 0 && (d.freeGb / d.totalGb) * 100 < diskFreePct && cool(`disk:${d.drive}`, 6 * 3600_000)) {
      alerts.push({ type: "disk_low", drive: d.drive, freeGb: d.freeGb, totalGb: d.totalGb });
    }
  }
  return { alerts, state: st };
}

export function alertToSlack(a) {
  const r = a.run;
  switch (a.type) {
    case "run_started":
      return { title: `:arrow_forward: Started — ${r.title}`, projectId: r.projectId, summary: `Running on RTX ${r.gpu}.${r.estimatedMinutes ? ` Estimated ~${r.estimatedMinutes} min.` : ""}` };
    case "run_finished":
      return { title: `:white_check_mark: Finished — ${r.title}`, projectId: r.projectId, summary: `Took ${durMin(r) ?? "?"} min on RTX ${r.gpu}.` };
    case "run_failed":
      return {
        title: `:rotating_light: ${r.status === "stopped" ? "Stopped" : "Failed"} — ${r.title}`,
        projectId: r.projectId,
        summary: `${r.outcomeNote || `Exited after ${durMin(r) ?? "?"} min on RTX ${r.gpu}.`}`,
        errorMessage: r.status === "failed" ? tailError(r.logPath) : null,
      };
    case "promotion":
      return { title: `:trophy: New champion — ${a.to}`, projectId: a.projectId || "chat-assistant", summary: `Replaces ${a.from}.` };
    case "unexpected_restart":
      return {
        title: ":warning: The desktop crashed and restarted",
        summary: `Back up since ${new Date(a.bootAt).toLocaleString("en-GB", { timeZone: "Asia/Riyadh" })} (Riyadh).${a.bugcheck ? ` Bugcheck ${a.bugcheck}.` : ""} Runs that were going have stopped — check the dashboard.`,
      };
    case "restart":
      return { title: ":arrows_counterclockwise: The desktop restarted", summary: "Planned restart (no crash recorded)." };
    case "gpu_hot":
      return { title: `:fire: ${a.gpu} is running hot (${a.temperatureC}°C)`, summary: "Above the limit for 3+ minutes. Check the case airflow." };
    case "disk_low":
      return { title: `:floppy_disk: ${a.drive} is almost full`, summary: `${a.freeGb} GB free of ${a.totalGb} GB. Open Storage cleanup on the dashboard.` };
    default:
      return { title: a.type, summary: "" };
  }
}

// Runs started before exit codes were recorded: a Traceback at the end of the log means it failed.
export function withGuessedOutcome(runs) {
  return runs.map((r) => {
    if (r.alive || r.outcome || r.exitCode != null) return r;
    const err = tailError(r.logPath);
    return err && /Traceback|Error:/.test(err) ? { ...r, exitCode: 1 } : r;
  });
}

export function startAlertMonitor({ slack, hardwareFn, intervalMs = 60_000, statePath = ALERT_STATE_PATH, log = console } = {}) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      pruneExternalRuns();
      const prev = loadState(statePath);
      const [hardware, crash] = await Promise.all([hardwareFn().catch(() => null), getCrashHistory().catch(() => null)]);
      let champion = null;
      try {
        champion = JSON.parse(fs.readFileSync(path.join(FOCUS_ROOT, "state.json"), "utf8")).championModel || null;
      } catch {}
      const disks = [];
      for (const d of [hardware?.disks?.e, hardware?.disks?.c].filter(Boolean)) {
        if (d.totalGb) disks.push({ drive: d.drive || d.path || "disk", freeGb: d.freeGb, totalGb: d.totalGb });
      }
      const { alerts, state } = evaluateAlerts(prev, { externalRuns: withGuessedOutcome(computeExternalRuns()), champion, crash, gpus: hardware?.gpus || [], disks });
      saveState(statePath, state);
      for (const a of alerts) {
        if (a.type === "run_finished") recordDuration(a.run.id, durMin(a.run));
        const m = alertToSlack(a);
        await slack.notifyEvent("system_alert", { ...m, forceNotify: true }).catch((e) => log.warn?.(`[alerts] slack: ${e.message}`));
      }
    } catch (e) {
      log.warn?.(`[alerts] ${e.message}`);
    } finally {
      busy = false;
    }
  };
  setTimeout(tick, 20_000);
  const t = setInterval(tick, intervalMs);
  t.unref?.();
  return { tick, stop: () => clearInterval(t) };
}
