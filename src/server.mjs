import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  CENTER_ROOT,
  WEB_DIR,
  ensureRuntimeDirs,
  getConfig,
  getPublicConfig,
  loadEnv,
  loadProjectsConfig,
  normalizeSlackChannelName,
  updateEnvFile,
} from "./env.mjs";
import { createDb } from "./db.mjs";
import { getHardwareSnapshot, getStorageSummary } from "./hardware.mjs";
import { readLock } from "./lock.mjs";
import { computeReadiness, computeSystemNotices } from "./notices.mjs";
import { computeExternalRuns, externalRunNotices, readRunLog, updateExternalRun } from "./external-runs.mjs";
import {
  buildAssistantScorecard,
  getAssistantBotStatus,
  getSystemHealth,
  sampleDisk,
  scanCleanup,
  lastCleanupScan,
  deleteCleanupItem,
  getBackupStatus,
} from "./insights.mjs";
import { startAlertMonitor } from "./alerts.mjs";
import { getCluster, getClusterSummary, startClusterMonitor } from "./cluster.mjs";
import { buildCalendar, readPlanned, readDurations } from "./calendar.mjs";
import { getResearchSummary, quarantineBatch } from "./research.mjs";
import { runPreflight } from "./preflight.mjs";
import { runPrune } from "./pruner.mjs";
import { createSlackService } from "./slack.mjs";
import { syncHistoryFromProjects } from "./history-sync.mjs";
import { TrainingScheduler } from "./scheduler.mjs";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webmanifest": "application/manifest+json",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

const DOC_LINKS = {};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) {
      throw new Error("Request body too large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function readTailLines(filePath, tail = 300) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const maxLines = Math.min(2000, Math.max(1, Number(tail) || 300));
  return lines.slice(-maxLines);
}

function buildBenchmarkViews(db, projectId = null) {
  const benchmarks = db.listBenchmarks({ projectId, limit: 250 });
  const projects = db.listProjects();
  const seriesByProject = {};
  const leaderboardByProject = {};

  for (const p of projects) {
    const projRows = benchmarks.filter((b) => b.projectId === p.id);
    // Trend series for challenger & baseline runs in chronological order
    seriesByProject[p.id] = [...projRows]
      .reverse()
      .map((b) => ({
        id: b.id,
        version: b.version,
        modelName: b.modelName,
        role: b.role,
        primaryScore: b.primaryScore,
        passed: b.passed,
        promoted: b.promoted,
        metrics: b.metrics,
        createdAt: b.createdAt,
      }));

    // Best/latest score per modelName
    const byModel = new Map();
    for (const b of projRows) {
      if (!byModel.has(b.modelName)) {
        byModel.set(b.modelName, {
          modelName: b.modelName,
          isChampion: p.championModel === b.modelName,
          latestScore: b.primaryScore,
          passed: b.passed,
          promoted: b.promoted,
          version: b.version,
          metrics: b.metrics,
          evaluatedAt: b.createdAt,
        });
      }
    }
    leaderboardByProject[p.id] = [...byModel.values()].sort(
      (a, b) => Number(b.isChampion) - Number(a.isChampion) || b.latestScore - a.latestScore
    );
  }

  return { benchmarks, seriesByProject, leaderboardByProject };
}

export function createApp({
  db,
  scheduler,
  slack,
  hardwareFn = getHardwareSnapshot,
  preflightFn = runPreflight,
  prunerFn = runPrune,
  storageFn = getStorageSummary,
  researchSummaryFn = getResearchSummary,
  quarantineBatchFn = quarantineBatch,
  updateEnvFn = updateEnvFile,
  clusterFn = getCluster,
  webDir = WEB_DIR,
}) {
  const sseClients = new Set();
  const calendarFor = (externalRuns = computeExternalRuns(), range = {}) =>
    buildCalendar({
      jobs: db.listJobs({ limit: 500 }),
      projects: db.listProjects(),
      orderedQueue: scheduler.getOrderedQueuePreview(),
      externalRuns,
      planned: readPlanned(),
      durations: readDurations(),
      ...range,
    });

  const broadcastSse = (eventPayload) => {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventPayload.type}\ndata: ${JSON.stringify(eventPayload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  scheduler.on("event", broadcastSse);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(reqUrl.pathname);
    const method = (req.method || "GET").toUpperCase();

    try {
      // SSE stream
      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, paused: scheduler.paused })}\n\n`);
        sseClients.add(res);
        const keepalive = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(keepalive);
            sseClients.delete(res);
          }
        }, 15000);
        req.on("close", () => {
          clearInterval(keepalive);
          sseClients.delete(res);
        });
        return;
      }

      // Health
      if (method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, {
          ok: true,
          service: "ai-training-center",
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          paused: scheduler.paused,
          runningJobId: scheduler.activeExecution?.jobId || null,
        });
      }

      // Full dashboard status
      if (method === "GET" && pathname === "/api/status") {
        const [hardware] = await Promise.all([hardwareFn()]);
        const projects = db.listProjects();
        const orderedQueue = scheduler.getOrderedQueuePreview();
        const runningJobs = db.listJobs({ status: "running", limit: 5 });
        const recentJobs = db.listJobs({ limit: 15 });
        const allQueued = db.listJobs({ status: "queued", limit: 500 });
        const externalRuns = computeExternalRuns();
        let nextUp = null;
        try {
          nextUp = calendarFor(externalRuns).upcoming.slice(0, 3);
        } catch {
          nextUp = null;
        }
        return sendJson(res, 200, {
          ok: true,
          paused: scheduler.paused,
          activeJob: runningJobs[0] || null,
          queuedCount: allQueued.length,
          orderedQueue,
          recentJobs,
          projects,
          hardware,
          lock: readLock(scheduler.lockPath),
          slack: slack.getStatus(),
          readiness: computeReadiness(db, projects),
          externalRuns,
          nextUp,
          cluster: getClusterSummary(),
          gpu3060External: externalRuns.find((r) => r.alive && r.gpu === "3060") || null,
          notices: [...externalRunNotices(externalRuns), ...computeSystemNotices(hardware)],
          config: getPublicConfig(),
        });
      }

      // Calendar: past, running, queued, scheduled and planned activity (estimated times)
      if (method === "GET" && pathname === "/api/calendar") {
        const from = Date.parse(reqUrl.searchParams.get("from") || "");
        const to = Date.parse(reqUrl.searchParams.get("to") || "");
        const range = {};
        if (!Number.isNaN(from)) range.fromMs = from;
        if (!Number.isNaN(to)) range.toMs = to;
        return sendJson(res, 200, calendarFor(undefined, range));
      }


      // Assistant scorecard per model version + optional live bot status
      if (method === "GET" && pathname === "/api/scorecard") {
        const bot = await getAssistantBotStatus();
        return sendJson(res, 200, { ok: true, scorecard: buildAssistantScorecard({ botModel: bot.model }), bot });
      }

      // System health: disk throughput, crash history, temperatures, checkpoint age
      if (method === "GET" && pathname === "/api/system-health") {
        const hardware = await hardwareFn().catch(() => null);
        return sendJson(res, 200, await getSystemHealth({ db, externalRuns: computeExternalRuns(), hardware }));
      }

      // Storage cleanup: big leftovers that are safe to delete (scan on demand), plus backup status
      if (method === "GET" && pathname === "/api/cleanup") {
        return sendJson(res, 200, { ok: true, scan: lastCleanupScan(), backup: getBackupStatus() });
      }
      if (method === "POST" && pathname === "/api/cleanup/scan") {
        const bot = await getAssistantBotStatus();
        const scan = scanCleanup({ externalRuns: computeExternalRuns(), scorecard: buildAssistantScorecard({ botModel: bot.model }) });
        return sendJson(res, 200, { ok: true, scan, backup: getBackupStatus() });
      }
      if (method === "POST" && pathname === "/api/cleanup/delete") {
        const body = await readJsonBody(req);
        if (body.confirm !== true) return sendJson(res, 400, { error: "Confirmation required" });
        const bot = await getAssistantBotStatus();
        const result = deleteCleanupItem(String(body.id || ""), { externalRuns: computeExternalRuns(), scorecard: buildAssistantScorecard({ botModel: bot.model }) });
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // External runs: live log tail and stop
      const extMatch = /^\/api\/external-runs\/([\w.-]+)\/(log|stop)$/.exec(pathname);
      if (extMatch) {
        const run = computeExternalRuns().find((r) => r.id === extMatch[1]);
        if (!run) return sendJson(res, 404, { error: "Run not found" });
        if (method === "GET" && extMatch[2] === "log") {
          const tail = Math.min(1000, Math.max(20, Number(reqUrl.searchParams.get("tail")) || 200));
          return sendJson(res, 200, { ok: true, id: run.id, alive: run.alive, log: readRunLog(run, tail) });
        }
        if (method === "POST" && extMatch[2] === "stop") {
          const body = await readJsonBody(req);
          if (body.confirm !== true) return sendJson(res, 400, { error: "Confirmation required" });
          if (!run.alive) return sendJson(res, 409, { error: "Run is not running" });
          await new Promise((resolve) => {
            const k = spawn("taskkill", ["/PID", String(run.pid), "/T", "/F"], { windowsHide: true });
            k.on("close", resolve);
            k.on("error", resolve);
          });
          updateExternalRun(run.id, { endedAt: new Date().toISOString(), outcome: "stopped", outcomeNote: "Stopped from the dashboard." });
          return sendJson(res, 200, { ok: true, id: run.id });
        }
      }

      // Cluster: tailnet machines, which are online, and combined resources
      if (method === "GET" && pathname === "/api/cluster") {
        return sendJson(res, 200, await clusterFn());
      }

      // Projects
      if (method === "GET" && pathname === "/api/projects") {
        return sendJson(res, 200, { projects: db.listProjects() });
      }

      const projMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (method === "PATCH" && projMatch) {
        const id = projMatch[1];
        const body = await readJsonBody(req);
        const existing = db.getProject(id);
        if (!existing) return sendJson(res, 404, { error: `Unknown project: ${id}` });
        const updated = db.updateProject(id, {
          enabled: body.enabled,
          schedule: body.schedule,
          budgets: body.budgets,
          championModel: body.championModel,
        });
        scheduler.emitEvent("queue_update", { projectUpdated: id });
        return sendJson(res, 200, { project: updated });
      }

      // Jobs list & enqueue
      if (method === "GET" && pathname === "/api/jobs") {
        const statusParam = reqUrl.searchParams.get("status");
        const projectId = reqUrl.searchParams.get("projectId");
        const limit = reqUrl.searchParams.get("limit") || 100;
        const status = statusParam ? statusParam.split(",").map((s) => s.trim()).filter(Boolean) : null;
        const jobs = db.listJobs({
          status: status && status.length === 1 ? status[0] : status,
          projectId: projectId || null,
          limit,
        });
        return sendJson(res, 200, {
          jobs,
          orderedQueue: scheduler.getOrderedQueuePreview(),
        });
      }

      if (method === "POST" && pathname === "/api/jobs") {
        const body = await readJsonBody(req);
        if (!body.projectId) {
          return sendJson(res, 400, { error: "projectId is required" });
        }
        const mode = ["train", "eval_only"].includes(body.mode) ? body.mode : "train";
        const result = scheduler.enqueue({
          projectId: body.projectId,
          mode,
          priority: body.priority,
          forceTrain: Boolean(body.forceTrain),
          dryRun: Boolean(body.dryRun),
          maxSftSamples: body.maxSftSamples ? Number(body.maxSftSamples) : null,
          maxDpoPairs: body.maxDpoPairs ? Number(body.maxDpoPairs) : null,
          maxEpochs: body.maxEpochs ? Number(body.maxEpochs) : null,
          maxRuntimeMinutes: body.maxRuntimeMinutes ? Number(body.maxRuntimeMinutes) : null,
          triggerSource: body.triggerSource || "api",
          dedupeKey: body.dedupeKey || null,
        });
        return sendJson(res, result.deduplicated ? 200 : 201, result);
      }

      const jobLogMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/logs$/);
      if (method === "GET" && jobLogMatch) {
        const job = db.getJob(jobLogMatch[1]);
        if (!job) return sendJson(res, 404, { error: "Job not found" });
        const tail = reqUrl.searchParams.get("tail") || 300;
        return sendJson(res, 200, {
          jobId: job.id,
          logPath: job.logPath,
          lines: readTailLines(job.logPath, tail),
        });
      }

      const jobCancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
      if (method === "POST" && jobCancelMatch) {
        const body = await readJsonBody(req);
        const updated = await scheduler.cancelJob(
          jobCancelMatch[1],
          body.reason || "Cancelled via API"
        );
        if (!updated) return sendJson(res, 404, { error: "Job not found" });
        return sendJson(res, 200, { job: updated });
      }

      const jobPrioMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/priority$/);
      if (method === "PATCH" && jobPrioMatch) {
        const body = await readJsonBody(req);
        if (!Number.isFinite(Number(body.priority))) {
          return sendJson(res, 400, { error: "Numeric priority is required" });
        }
        const updated = db.setJobPriority(jobPrioMatch[1], Number(body.priority));
        if (!updated) return sendJson(res, 404, { error: "Job not found" });
        scheduler.emitEvent("queue_update", { jobId: updated.id, priority: updated.priority });
        return sendJson(res, 200, { job: updated });
      }

      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (method === "GET" && jobMatch) {
        const job = db.getJob(jobMatch[1]);
        if (!job) return sendJson(res, 404, { error: "Job not found" });
        return sendJson(res, 200, { job });
      }

      // Queue pause / resume
      if (method === "POST" && pathname === "/api/queue/pause") {
        scheduler.pause();
        return sendJson(res, 200, { ok: true, paused: true });
      }
      if (method === "POST" && pathname === "/api/queue/resume") {
        scheduler.resume();
        return sendJson(res, 200, { ok: true, paused: false });
      }

      // Benchmarks
      if (method === "GET" && pathname === "/api/benchmarks") {
        const projectId = reqUrl.searchParams.get("projectId") || null;
        return sendJson(res, 200, buildBenchmarkViews(db, projectId));
      }

      // Research & Curation
      if (method === "GET" && pathname === "/api/research") {
        return sendJson(res, 200, { ok: true, ...researchSummaryFn() });
      }

      if (method === "POST" && pathname === "/api/research/quarantine") {
        const body = await readJsonBody(req);
        if (!body.batchId) {
          return sendJson(res, 400, { error: "batchId is required" });
        }
        const resQ = quarantineBatchFn({
          batchId: String(body.batchId),
          reason: String(body.reason || "Quarantined from dashboard"),
        });
        if (!resQ.ok) return sendJson(res, 404, resQ);
        scheduler.emitEvent("queue_update", { quarantinedBatch: body.batchId });
        return sendJson(res, 200, resQ);
      }

      if (method === "POST" && pathname === "/api/research/notify") {
        const body = await readJsonBody(req);
        const eventType = ["research_digest", "eval_review"].includes(body.eventType)
          ? body.eventType
          : "research_digest";
        const result = await slack.notifyEvent(eventType, {
          forceNotify: true,
          projectId: body.projectId || null,
          projectName: body.projectName || null,
          title: body.title || null,
          summary: body.summary || "",
          details: body.details || "",
        });
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      // Preflight
      if (method === "POST" && pathname === "/api/preflight") {
        const body = await readJsonBody(req);
        const project = body.projectId ? db.getProject(body.projectId) : null;
        const result = await preflightFn({
          project,
          mode: body.mode || "train",
          dryRun: Boolean(body.dryRun),
          attemptOllamaRecovery: Boolean(body.attemptOllamaRecovery),
        });
        return sendJson(res, 200, result);
      }

      // Prune
      if (method === "POST" && pathname === "/api/prune") {
        const body = await readJsonBody(req);
        const activeJob = scheduler.activeExecution
          ? db.getJob(scheduler.activeExecution.jobId)
          : null;
        const result = await prunerFn({
          db,
          dryRun: Boolean(body.dryRun),
          activeProjectId: activeJob?.projectId || null,
        });
        return sendJson(res, 200, result);
      }

      // Storage breakdown
      if (method === "GET" && pathname === "/api/storage") {
        return sendJson(res, 200, { storage: storageFn() });
      }

      // Slack endpoints
      if (method === "GET" && pathname === "/api/slack/status") {
        return sendJson(res, 200, {
          ...slack.getStatus(),
          config: getPublicConfig(),
        });
      }

      if (method === "POST" && pathname === "/api/slack/config") {
        const body = await readJsonBody(req);
        const patch = {};
        if (body.clearBotToken) {
          patch.SLACK_BOT_TOKEN = "";
          db.setSetting("slack_channel_id", "");
        } else if (typeof body.slackBotToken === "string" && body.slackBotToken.trim()) {
          patch.SLACK_BOT_TOKEN = body.slackBotToken.trim();
        }
        if (body.clearWebhookUrl) {
          patch.SLACK_WEBHOOK_URL = "";
        } else if (typeof body.slackWebhookUrl === "string" && body.slackWebhookUrl.trim()) {
          patch.SLACK_WEBHOOK_URL = body.slackWebhookUrl.trim();
        }
        if (typeof body.slackChannel === "string" && body.slackChannel.trim()) {
          patch.SLACK_CHANNEL = normalizeSlackChannelName(body.slackChannel);
          db.setSetting("slack_channel_id", "");
        }
        if (body.slackNotifySkipped !== undefined) {
          patch.SLACK_NOTIFY_SKIPPED = body.slackNotifySkipped ? "true" : "false";
        }
        updateEnvFn(patch);
        return sendJson(res, 200, {
          ok: true,
          ...slack.getStatus(),
          config: getPublicConfig(),
        });
      }

      if (method === "POST" && pathname === "/api/slack/setup") {
        const body = await readJsonBody(req);
        const patch = {};
        if (typeof body.slackBotToken === "string" && body.slackBotToken.trim()) {
          patch.SLACK_BOT_TOKEN = body.slackBotToken.trim();
        }
        if (typeof body.slackChannel === "string" && body.slackChannel.trim()) {
          patch.SLACK_CHANNEL = normalizeSlackChannelName(body.slackChannel);
        }
        if (Object.keys(patch).length > 0) {
          updateEnvFn(patch);
        }
        const ensureRes = await slack.ensureTrainingChannel({
          botToken: body.slackBotToken || null,
          channelName: body.slackChannel || null,
        });
        let testRes = null;
        if (ensureRes.ok && body.sendTest !== false) {
          testRes = await slack.notifyEvent("test", {
            note: `Channel #${ensureRes.channelName} verified and ready for queue & benchmark alerts.`,
          });
        }
        return sendJson(res, ensureRes.ok ? 200 : 400, {
          ...ensureRes,
          testNotification: testRes,
          config: getPublicConfig(),
        });
      }

      if (method === "POST" && pathname === "/api/slack/test") {
        const body = await readJsonBody(req);
        const result = await slack.notifyEvent("test", {
          forceNotify: true,
          note: body.note || "Manual test card from AI Training Center",
        });
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      if (method === "GET" && pathname === "/api/notifications") {
        return sendJson(res, 200, { notifications: db.listNotifications(100) });
      }

      if (method === "POST" && pathname === "/api/sync-history") {
        const imported = syncHistoryFromProjects(db);
        return sendJson(res, 200, { ok: true, imported });
      }

      if (method === "GET" && DOC_LINKS[pathname]) {
        const file = path.join(CENTER_ROOT, DOC_LINKS[pathname]);
        if (!fs.existsSync(file)) return sendJson(res, 404, { error: "Not found" });
        res.writeHead(200, { "Content-Type": MIME_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-cache" });
        fs.createReadStream(file).pipe(res);
        return;
      }

      // Static dashboard files
      if (method === "GET" && !pathname.startsWith("/api/")) {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const resolved = path.resolve(webDir, rel);
        if (!resolved.startsWith(path.resolve(webDir))) {
          return sendJson(res, 403, { error: "Forbidden" });
        }
        if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
          return sendJson(res, 404, { error: "Not found" });
        }
        const ext = path.extname(resolved).toLowerCase();
        const isAsset = pathname.startsWith("/assets/");
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "Cache-Control": isAsset ? "public, max-age=86400" : "no-cache",
        });
        fs.createReadStream(resolved).pipe(res);
        return;
      }

      return sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, 500, { error: err?.message || String(err) });
    }
  });

  server.on("close", () => {
    sseClients.clear();
  });

  return server;
}

export async function startServer({ port = null, host = null } = {}) {
  loadEnv();
  ensureRuntimeDirs();
  const cfg = getConfig();
  const db = createDb();
  db.syncProjectsFromConfig(loadProjectsConfig());
  syncHistoryFromProjects(db);

  const slack = createSlackService({ db });
  const scheduler = new TrainingScheduler({ db, slack });
  const server = createApp({ db, scheduler, slack });

  const bindPort = port ?? cfg.port;
  const bindHost = host ?? cfg.host;

  await new Promise((resolve) => {
    server.listen(bindPort, bindHost, resolve);
  });
  scheduler.start();
  startClusterMonitor();
  startAlertMonitor({ slack, hardwareFn: getHardwareSnapshot });
  sampleDisk().catch(() => {});
  setInterval(() => sampleDisk().catch(() => {}), 60_000).unref();

  const shutdown = async () => {
    await scheduler.stop();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const addr = server.address();
  console.log(`[ai-training-center] Listening at http://${bindHost}:${addr.port}`);
  return { server, db, scheduler, slack };
}

const isMain =
  process.env.TC_AUTO_START === "1" ||
  (process.argv[1] &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href);

if (isMain) {
  startServer().catch((err) => {
    console.error("[ai-training-center] Fatal startup error:", err);
    process.exit(1);
  });
}
