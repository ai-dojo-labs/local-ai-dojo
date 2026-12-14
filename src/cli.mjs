import {
  getConfig,
  loadEnv,
  loadProjectsConfig,
  normalizeSlackChannelName,
  updateEnvFile,
} from "./env.mjs";
import { createDb } from "./db.mjs";
import { getHardwareSnapshot } from "./hardware.mjs";
import { readLock } from "./lock.mjs";
import { runPreflight } from "./preflight.mjs";
import { runPrune } from "./pruner.mjs";
import { createSlackService } from "./slack.mjs";
import { syncHistoryFromProjects } from "./history-sync.mjs";
import { selectNextJob } from "./scheduler.mjs";

loadEnv();

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function apiFetch(pathname, { method = "GET", body = null } = {}) {
  const cfg = getConfig();
  const base = `http://${cfg.host}:${cfg.port}`;
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(json.error || `HTTP ${res.status}`);
  }
  return json;
}

async function isDaemonOnline() {
  try {
    await apiFetch("/api/health");
    return true;
  } catch {
    return false;
  }
}

function printHelp() {
  console.log(`AI Training Center CLI (tc)

Usage:
  tc status
  tc queue
  tc enqueue <projectId> [--mode train|eval_only] [--force] [--dry-run] [--priority 50] [--max-sft N] [--max-dpo N] [--max-epochs N] [--source manual]
  tc cancel <jobId>
  tc pause
  tc resume
  tc runs [--project <id>] [--limit 20]
  tc benchmarks [--project <id>]
  tc logs <jobId> [--tail 120]
  tc preflight [--project <id>] [--dry-run]
  tc prune [--dry-run]
  tc slack status
  tc slack setup [--token xoxb-...] [--channel ai-training] [--no-test]
  tc slack test [--note "..."]
  tc sync-history
`);
}

function getLocalDb() {
  const db = createDb();
  db.syncProjectsFromConfig(loadProjectsConfig());
  return db;
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0] || "status";
  const sub = positional[1];

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  const online = await isDaemonOnline();

  if (cmd === "status") {
    if (online) {
      const s = await apiFetch("/api/status");
      if (flags.json) return console.log(JSON.stringify(s, null, 2));
      const g0 = s.hardware?.trainingGpu;
      const g1 = s.hardware?.inferenceGpu;
      console.log(`AI Training Center : ONLINE (paused=${s.paused})`);
      console.log(
        `RTX 3060 (Train)   : ${g0 ? `${g0.memoryUsedMb}/${g0.memoryTotalMb} MiB (${g0.utilizationPct}% util, ${g0.temperatureC}°C)` : "N/A"}`
      );
      console.log(
        `RTX 2080 (Ollama)  : ${g1 ? `${g1.memoryUsedMb}/${g1.memoryTotalMb} MiB (${g1.utilizationPct}% util, ${g1.temperatureC}°C)` : "N/A"}`
      );
      console.log(
        `RAM / Disk         : RAM ${s.hardware?.ram?.freeGb}/${s.hardware?.ram?.totalGb} GB free | Workspace ${s.hardware?.disks?.e?.freeGb} GB free | System ${s.hardware?.disks?.c?.freeGb} GB free`
      );
      console.log(
        `Ollama / Slack     : Ollama ${s.hardware?.ollama?.ok ? `v${s.hardware.ollama.version}` : "DOWN"} | Slack ${s.slack?.mode} (#${s.slack?.channelName})`
      );
      console.log(
        `Active / Queued    : ${s.activeJob ? `${s.activeJob.id} (${s.activeJob.projectId}, stage=${s.activeJob.stage})` : "idle"} | queued=${s.queuedCount}`
      );
      console.table(
        s.projects.map((p) => ({
          id: p.id,
          runtime: p.runtime,
          enabled: p.enabled,
          champion: p.championModel || "-",
          schedule: p.schedule?.mode || "manual",
          lastServed: p.lastServedAt ? p.lastServedAt.slice(0, 19) : "never",
          gpuMin: p.totalGpuMinutes,
        }))
      );
      return;
    }

    const db = getLocalDb();
    try {
      const hardware = await getHardwareSnapshot();
      const projects = db.listProjects();
      const queued = db.listJobs({ status: "queued" });
      console.log(`AI Training Center : OFFLINE (showing local DB + hardware)`);
      console.log(`Training GPU VRAM  : ${hardware.trainingGpu?.memoryFreeMb ?? "?"} MiB | Disk free: ${hardware.disks.e.freeGb} GB | Queued: ${queued.length}`);
      console.table(projects.map((p) => ({ id: p.id, enabled: p.enabled, champion: p.championModel || "-", lastServed: p.lastServedAt || "never" })));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "queue") {
    let ordered = [];
    let active = null;
    if (online) {
      const s = await apiFetch("/api/status");
      ordered = s.orderedQueue || [];
      active = s.activeJob;
    } else {
      const db = getLocalDb();
      try {
        active = db.listJobs({ status: "running", limit: 1 })[0] || null;
        const projects = db.listProjects();
        const map = new Map(projects.map((p) => [p.id, p]));
        const rem = db.listJobs({ status: "queued" });
        while (rem.length > 0) {
          const next = selectNextJob({ queuedJobs: rem, projectsById: map });
          if (!next) break;
          ordered.push(next);
          rem.splice(rem.findIndex((j) => j.id === next.id), 1);
        }
      } finally {
        db.close();
      }
    }
    if (active) console.log(`ACTIVE: ${active.id} | ${active.projectId} | stage=${active.stage}`);
    if (ordered.length === 0) {
      console.log("Queue is empty.");
      return;
    }
    console.table(
      ordered.map((j, i) => ({
        order: i + 1,
        id: j.id,
        project: j.projectId,
        mode: j.mode,
        prio: j.priority,
        dryRun: j.dryRun,
        force: j.forceTrain,
        source: j.triggerSource,
        createdAt: j.createdAt.slice(0, 19),
      }))
    );
    return;
  }

  if (cmd === "enqueue") {
    const projectId = sub;
    if (!projectId) throw new Error("Usage: tc enqueue <projectId>");
    const payload = {
      projectId,
      mode: flags.mode || "train",
      forceTrain: Boolean(flags.force),
      dryRun: Boolean(flags["dry-run"] || flags.dryRun),
      priority: flags.priority ? Number(flags.priority) : 50,
      maxSftSamples: flags["max-sft"] ? Number(flags["max-sft"]) : undefined,
      maxDpoPairs: flags["max-dpo"] ? Number(flags["max-dpo"]) : undefined,
      maxEpochs: flags["max-epochs"] ? Number(flags["max-epochs"]) : undefined,
      triggerSource: flags.source || "cli",
    };
    if (online) {
      const res = await apiFetch("/api/jobs", { method: "POST", body: payload });
      console.log(`Enqueued ${res.job.id} (${res.job.projectId}, status=${res.job.status}, deduplicated=${res.deduplicated})`);
      return;
    }
    const db = getLocalDb();
    try {
      const res = db.enqueueJob(payload);
      console.log(`Enqueued locally (daemon offline) ${res.job.id} (${res.job.projectId})`);
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "cancel") {
    if (!sub) throw new Error("Usage: tc cancel <jobId>");
    if (online) {
      const res = await apiFetch(`/api/jobs/${encodeURIComponent(sub)}/cancel`, {
        method: "POST",
        body: { reason: "Cancelled via CLI" },
      });
      console.log(`Job ${res.job.id}: status=${res.job.status}`);
      return;
    }
    const db = getLocalDb();
    try {
      const job = db.cancelJob(sub, "Cancelled via CLI");
      console.log(`Job ${job?.id || sub}: status=${job?.status || "not_found"}`);
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "pause" || cmd === "resume") {
    if (!online) throw new Error("Daemon is offline; start AI Training Center first.");
    const res = await apiFetch(`/api/queue/${cmd}`, { method: "POST", body: {} });
    console.log(`Queue paused=${res.paused}`);
    return;
  }

  if (cmd === "runs") {
    const qs = new URLSearchParams();
    if (flags.project) qs.set("projectId", flags.project);
    if (flags.limit) qs.set("limit", String(flags.limit));
    let jobs;
    if (online) {
      jobs = (await apiFetch(`/api/jobs?${qs.toString()}`)).jobs;
    } else {
      const db = getLocalDb();
      try {
        jobs = db.listJobs({ projectId: flags.project || null, limit: Number(flags.limit || 25) });
      } finally {
        db.close();
      }
    }
    console.table(
      jobs.map((j) => ({
        id: j.id,
        project: j.projectId,
        mode: j.mode,
        status: j.status,
        stage: j.stage || "-",
        dryRun: j.dryRun,
        model: j.summary?.model || "-",
        promoted: j.summary?.promoted ?? "-",
        durMin: j.summary?.durationMin ?? "-",
        createdAt: j.createdAt.slice(0, 19),
      }))
    );
    return;
  }

  if (cmd === "benchmarks") {
    let rows;
    if (online) {
      const qs = flags.project ? `?projectId=${encodeURIComponent(flags.project)}` : "";
      rows = (await apiFetch(`/api/benchmarks${qs}`)).benchmarks;
    } else {
      const db = getLocalDb();
      try {
        syncHistoryFromProjects(db);
        rows = db.listBenchmarks({ projectId: flags.project || null });
      } finally {
        db.close();
      }
    }
    console.table(
      rows.map((b) => ({
        id: b.id,
        project: b.projectId,
        ver: b.version ?? "-",
        model: b.modelName,
        role: b.role,
        score: b.primaryScore,
        passed: b.passed,
        promoted: b.promoted,
        at: b.createdAt.slice(0, 19),
      }))
    );
    return;
  }

  if (cmd === "logs") {
    if (!sub) throw new Error("Usage: tc logs <jobId>");
    const tail = Number(flags.tail || 120);
    const res = await apiFetch(`/api/jobs/${encodeURIComponent(sub)}/logs?tail=${tail}`);
    for (const line of res.lines || []) {
      console.log(line);
    }
    return;
  }

  if (cmd === "preflight") {
    if (online) {
      const res = await apiFetch("/api/preflight", {
        method: "POST",
        body: {
          projectId: flags.project || null,
          dryRun: Boolean(flags["dry-run"] || flags.dryRun),
        },
      });
      console.log(`Preflight ok=${res.ok}`);
      console.table(res.checks);
      return;
    }
    const db = getLocalDb();
    try {
      const proj = flags.project ? db.getProject(flags.project) : null;
      const res = await runPreflight({
        project: proj,
        dryRun: Boolean(flags["dry-run"] || flags.dryRun),
        attemptOllamaRecovery: false,
      });
      console.log(`Preflight ok=${res.ok}`);
      console.table(res.checks);
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "prune") {
    const dryRun = Boolean(flags["dry-run"] || flags.dryRun);
    if (online) {
      const res = await apiFetch("/api/prune", { method: "POST", body: { dryRun } });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const db = getLocalDb();
    try {
      const lock = readLock();
      const res = await runPrune({ db, dryRun, activeProjectId: lock?.projectId || null });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "slack") {
    if (sub === "setup") {
      if (online) {
        const res = await apiFetch("/api/slack/setup", {
          method: "POST",
          body: {
            slackBotToken: flags.token || undefined,
            slackChannel: flags.channel || undefined,
            sendTest: !flags["no-test"],
          },
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const db = getLocalDb();
      try {
        const patch = {};
        if (flags.token) patch.SLACK_BOT_TOKEN = String(flags.token).trim();
        if (flags.channel) patch.SLACK_CHANNEL = normalizeSlackChannelName(flags.channel);
        if (Object.keys(patch).length > 0) updateEnvFile(patch);
        const slack = createSlackService({ db });
        const ensureRes = await slack.ensureTrainingChannel();
        let testRes = null;
        if (ensureRes.ok && !flags["no-test"]) {
          testRes = await slack.notifyEvent("test", { forceNotify: true });
        }
        console.log(JSON.stringify({ ...ensureRes, testNotification: testRes }, null, 2));
      } finally {
        db.close();
      }
      return;
    }

    if (sub === "test") {
      if (online) {
        const res = await apiFetch("/api/slack/test", {
          method: "POST",
          body: { note: flags.note || undefined },
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const db = getLocalDb();
      try {
        const slack = createSlackService({ db });
        const res = await slack.notifyEvent("test", { forceNotify: true, note: flags.note });
        console.log(JSON.stringify(res, null, 2));
      } finally {
        db.close();
      }
      return;
    }

    if (online) {
      const res = await apiFetch("/api/slack/status");
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const db = getLocalDb();
    try {
      const slack = createSlackService({ db });
      console.log(JSON.stringify(slack.getStatus(), null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "sync-history") {
    if (online) {
      const res = await apiFetch("/api/sync-history", { method: "POST", body: {} });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const db = getLocalDb();
    try {
      const imported = syncHistoryFromProjects(db);
      console.log(JSON.stringify({ ok: true, imported }, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(`[tc] Error: ${err?.message || err}`);
  process.exit(1);
});
