import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { JOB_LOGS_DIR, LOCK_FILE_PATH, getConfig } from "./env.mjs";
import { getAdapter } from "./adapters/index.mjs";
import {
  acquireLock,
  cleanupStaleLock,
  readLock,
  releaseLock,
  updateLockChildPid,
} from "./lock.mjs";
import { runPreflight } from "./preflight.mjs";
import { runPrune } from "./pruner.mjs";
import { getHardwareSnapshot } from "./hardware.mjs";
import { syncHistoryFromProjects } from "./history-sync.mjs";

const execFileAsync = promisify(execFile);

/**
 * Pure Fair Round-Robin + Priority Aging selector.
 *
 * Effective priority = job.priority + floor(waitHours / 6) * 10
 * Within the same effective priority tier, picks the project with the oldest
 * `lastServedAt` (null / never served first), then oldest `createdAt` (FIFO).
 */
export function selectNextJob({ queuedJobs, projectsById, nowMs = Date.now() }) {
  const eligible = (queuedJobs || []).filter((job) => {
    if (job.status !== "queued") return false;
    const proj = projectsById.get(job.projectId);
    return Boolean(proj && proj.enabled);
  });

  if (eligible.length === 0) return null;

  const scored = eligible.map((job) => {
    const createdMs = Date.parse(job.createdAt) || nowMs;
    const waitHours = Math.max(0, (nowMs - createdMs) / 3600000);
    const effectivePriority = Number(job.priority || 50) + Math.floor(waitHours / 6) * 10;
    const proj = projectsById.get(job.projectId);
    const lastServedMs = proj?.lastServedAt ? Date.parse(proj.lastServedAt) : Number.NEGATIVE_INFINITY;
    return {
      job,
      effectivePriority,
      lastServedMs: Number.isFinite(lastServedMs) ? lastServedMs : Number.NEGATIVE_INFINITY,
      createdMs,
    };
  });

  scored.sort((a, b) => {
    if (b.effectivePriority !== a.effectivePriority) {
      return b.effectivePriority - a.effectivePriority;
    }
    if (a.lastServedMs !== b.lastServedMs) {
      return a.lastServedMs - b.lastServedMs;
    }
    return a.createdMs - b.createdMs;
  });

  return scored[0].job;
}

export function getScheduledWindowKey(schedule, now = new Date()) {
  if (!schedule || schedule.mode === "manual") return null;
  const hour = Number(schedule.hour ?? 3);
  const minute = Number(schedule.minute ?? 0);

  const curMinutes = now.getHours() * 60 + now.getMinutes();
  const targetMinutes = hour * 60 + minute;
  const diff = curMinutes - targetMinutes;
  if (diff < 0 || diff >= 59) return null;

  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");

  if (schedule.mode === "daily") {
    return `daily-${yyyy}-${mm}-${dd}-${String(hour).padStart(2, "0")}`;
  }
  if (schedule.mode === "weekly") {
    const targetDay = Number(schedule.dayOfWeek ?? 0);
    if (now.getDay() !== targetDay) return null;
    return `weekly-${yyyy}-${mm}-${dd}-${String(hour).padStart(2, "0")}`;
  }
  return null;
}

export function checkScheduledProjects(db, now = new Date()) {
  const projects = db.listProjects();
  const enqueued = [];
  for (const proj of projects) {
    if (!proj.enabled) continue;
    const windowKey = getScheduledWindowKey(proj.schedule, now);
    if (!windowKey) continue;
    if (proj.lastScheduledWindow === windowKey) continue;

    db.updateProject(proj.id, { lastScheduledWindow: windowKey });
    const res = db.enqueueJob({
      projectId: proj.id,
      mode: "train",
      forceTrain: false,
      dryRun: false,
      triggerSource: "scheduled",
      dedupeKey: `sched:${proj.id}:${windowKey}`,
    });
    if (!res.deduplicated) {
      enqueued.push(res.job);
    }
  }
  return enqueued;
}

async function killProcessTree(pid, childRef = null) {
  if (pid && process.platform === "win32") {
    try {
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        timeout: 8000,
        windowsHide: true,
      });
      return;
    } catch {
      // fall through
    }
  }
  if (childRef) {
    try {
      childRef.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

export class TrainingScheduler extends EventEmitter {
  constructor({
    db,
    slack = null,
    lockPath = LOCK_FILE_PATH,
    logsDir = JOB_LOGS_DIR,
    preflightFn = runPreflight,
    prunerFn = runPrune,
    hardwareFn = getHardwareSnapshot,
    spawnFn = spawn,
    pollIntervalMs = 2000,
    telemetryIntervalMs = 60000,
  }) {
    super();
    this.db = db;
    this.slack = slack;
    this.lockPath = lockPath;
    this.logsDir = logsDir;
    this.preflightFn = preflightFn;
    this.prunerFn = prunerFn;
    this.hardwareFn = hardwareFn;
    this.spawnFn = spawnFn;
    this.pollIntervalMs = pollIntervalMs;
    this.telemetryIntervalMs = telemetryIntervalMs;

    this.paused = Boolean(this.db.getSetting("queue_paused", false));
    this.running = false;
    this.activeExecution = null;
    this._stopped = false;
    this._pollTimer = null;
    this._scheduleTimer = null;
    this._telemetryTimer = null;
    this._ticking = false;
  }

  start() {
    this._stopped = false;
    fs.mkdirSync(this.logsDir, { recursive: true });
    cleanupStaleLock(this.lockPath);
    const orphaned = this.db.markOrphanedRunningJobsFailed();
    if (orphaned.length > 0) {
      this.emitEvent("queue_update", { orphaned });
    }
    syncHistoryFromProjects(this.db);

    this._pollTimer = setInterval(() => {
      this.tick().catch(() => {});
    }, this.pollIntervalMs);
    this._scheduleTimer = setInterval(() => {
      const added = checkScheduledProjects(this.db, new Date());
      if (added.length > 0) {
        this.emitEvent("queue_update", { added });
        this.tick().catch(() => {});
      }
    }, 60000);
    this._telemetryTimer = setInterval(() => {
      this.sampleTelemetry().catch(() => {});
    }, this.telemetryIntervalMs);

    // Initial telemetry & queue tick
    this.sampleTelemetry().catch(() => {});
    setTimeout(() => {
      this.tick().catch(() => {});
    }, 250);
  }

  async stop() {
    this._stopped = true;
    clearInterval(this._pollTimer);
    clearInterval(this._scheduleTimer);
    clearInterval(this._telemetryTimer);
    if (this.activeExecution) {
      await this.cancelJob(this.activeExecution.jobId, "Daemon shutting down");
    }
  }

  emitEvent(type, data) {
    this.emit("event", { type, data, ts: new Date().toISOString() });
  }

  pause() {
    this.paused = true;
    this.db.setSetting("queue_paused", true);
    this.emitEvent("queue_update", { paused: true });
    return true;
  }

  resume() {
    this.paused = false;
    this.db.setSetting("queue_paused", false);
    this.emitEvent("queue_update", { paused: false });
    this.tick().catch(() => {});
    return true;
  }

  enqueue(input) {
    const res = this.db.enqueueJob(input);
    this.emitEvent("queue_update", { enqueued: res.job, deduplicated: res.deduplicated });
    if (!this.paused && !this._stopped) {
      setImmediate(() => {
        this.tick().catch(() => {});
      });
    }
    return res;
  }

  async cancelJob(jobId, reason = "Cancelled by operator") {
    const existing = this.db.getJob(jobId);
    if (!existing) return null;
    if (existing.status === "queued") {
      const updated = this.db.cancelJob(jobId, reason);
      this.emitEvent("job_update", updated);
      this.emitEvent("queue_update", { cancelled: jobId });
      return updated;
    }
    if (existing.status === "running" && this.activeExecution?.jobId === jobId) {
      this.activeExecution.cancelled = true;
      this.activeExecution.cancelReason = reason;
      await killProcessTree(this.activeExecution.pid, this.activeExecution.child);
      return this.db.getJob(jobId);
    }
    return existing;
  }

  async sampleTelemetry() {
    try {
      const snap = await this.hardwareFn();
      this.db.insertTelemetry({
        gpu0Util: snap.trainingGpu?.utilizationPct ?? null,
        gpu0VramUsedMb: snap.trainingGpu?.memoryUsedMb ?? null,
        gpu0VramTotalMb: snap.trainingGpu?.memoryTotalMb ?? null,
        gpu0TempC: snap.trainingGpu?.temperatureC ?? null,
        gpu1Util: snap.inferenceGpu?.utilizationPct ?? null,
        gpu1VramUsedMb: snap.inferenceGpu?.memoryUsedMb ?? null,
        gpu1VramTotalMb: snap.inferenceGpu?.memoryTotalMb ?? null,
        ramUsedGb: snap.ram?.usedGb ?? null,
        ramTotalGb: snap.ram?.totalGb ?? null,
        eFreeGb: snap.disks?.e?.freeGb ?? null,
        cFreeGb: snap.disks?.c?.freeGb ?? null,
        ollamaOk: Boolean(snap.ollama?.ok),
      });
      this.db.pruneOldTelemetry(24);
      this.emitEvent("telemetry", snap);
    } catch {
      // non-fatal
    }
  }

  getOrderedQueuePreview() {
    const projects = this.db.listProjects();
    const byId = new Map(projects.map((p) => [p.id, p]));
    const queued = this.db.listJobs({ status: "queued", limit: 200 });
    const ordered = [];
    const remaining = [...queued];
    const simulatedServed = new Map(projects.map((p) => [p.id, p.lastServedAt]));

    while (remaining.length > 0) {
      const simMap = new Map(
        projects.map((p) => [p.id, { ...p, lastServedAt: simulatedServed.get(p.id) }])
      );
      const next = selectNextJob({ queuedJobs: remaining, projectsById: simMap });
      if (!next) break;
      ordered.push(next);
      simulatedServed.set(next.projectId, new Date(Date.now() + ordered.length * 1000).toISOString());
      const idx = remaining.findIndex((j) => j.id === next.id);
      remaining.splice(idx, 1);
    }
    return ordered;
  }

  async tick() {
    if (this._stopped || this.paused || this._ticking || this.running) return;
    this._ticking = true;
    let waitingOnExternalLock = false;
    try {
      const projects = this.db.listProjects();
      const projectsById = new Map(projects.map((p) => [p.id, p]));
      const queued = this.db.listJobs({ status: "queued", limit: 100 });
      const nextJob = selectNextJob({ queuedJobs: queued, projectsById });
      if (!nextJob) return;

      // An external run (registered lock with a live pid) owns the 3060: keep jobs queued, don't fail them.
      const held = cleanupStaleLock(this.lockPath);
      if (held.lock) {
        waitingOnExternalLock = true; // regular poll timer retries; no immediate re-tick
        return;
      }

      const project = projectsById.get(nextJob.projectId);
      await this.executeJob(nextJob, project);
    } finally {
      this._ticking = false;
      if (!this._stopped && !this.paused && !this.running && !waitingOnExternalLock) {
        const remaining = this.db.listJobs({ status: "queued", limit: 1 });
        if (remaining.length > 0) {
          setImmediate(() => {
            this.tick().catch(() => {});
          });
        }
      }
    }
  }

  async executeJob(job, project) {
    this.running = true;
    const logPath = path.join(this.logsDir, `${job.id}.log`);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const logStream = fs.createWriteStream(logPath, { flags: "a", encoding: "utf8" });

    const writeLog = (streamName, text) => {
      const clean = String(text || "");
      logStream.write(clean);
      for (const line of clean.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.emitEvent("job_log", { jobId: job.id, stream: streamName, line });
        const stageMatch = line.match(/^\[TC_STAGE\]\s+(\S+)/);
        if (stageMatch) {
          const updated = this.db.updateJob(job.id, { stage: stageMatch[1] });
          this.emitEvent("job_update", updated);
        }
      }
    };

    let lockAcquired = false;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    try {
      let currentJob = this.db.updateJob(job.id, {
        status: "running",
        stage: "preflight",
        logPath,
        startedAt,
      });
      this.emitEvent("job_update", currentJob);
      writeLog("system", `[${startedAt}] Starting job ${job.id} (${project.id}, mode=${job.mode}, dryRun=${job.dryRun})\n`);

      const preflight = await this.preflightFn({
        project,
        mode: job.mode,
        dryRun: job.dryRun,
        attemptOllamaRecovery: true,
      });
      for (const chk of preflight.checks) {
        writeLog("system", `[preflight:${chk.status}] ${chk.name}: ${chk.detail}\n`);
      }

      if (!preflight.ok) {
        const reason = preflight.checks
          .filter((c) => c.status === "fail")
          .map((c) => c.detail)
          .join("; ");
        throw new Error(`Preflight failed: ${reason}`);
      }

      const lockRes = acquireLock(
        { jobId: job.id, projectId: project.id, runtime: project.runtime },
        this.lockPath
      );
      if (!lockRes.acquired) {
        throw new Error(`Training GPU lock is currently held by ${JSON.stringify(lockRes.holder)}`);
      }
      lockAcquired = true;

      if (this.slack && (!job.dryRun || getConfig().slackNotifyDryRuns)) {
        this.slack
          .notifyEvent("job_started", {
            jobId: job.id,
            dryRun: Boolean(job.dryRun),
            projectId: project.id,
            projectName: project.name,
            mode: job.mode,
            championBefore: project.championModel,
          })
          .catch(() => {});
      }

      const adapter = getAdapter(project.id);
      const cmdSpec = adapter.buildCommand(currentJob, project);
      writeLog("system", `[exec] ${cmdSpec.command} ${cmdSpec.args.join(" ")}\n`);

      currentJob = this.db.updateJob(job.id, { stage: "running" });
      this.emitEvent("job_update", currentJob);

      let stdoutBuf = "";
      let stderrBuf = "";
      let timedOut = false;

      const execState = {
        jobId: job.id,
        pid: null,
        child: null,
        cancelled: false,
        cancelReason: "",
      };
      this.activeExecution = execState;

      const exitCode = await new Promise((resolve, reject) => {
        const child = this.spawnFn(cmdSpec.command, cmdSpec.args, {
          cwd: cmdSpec.cwd,
          env: cmdSpec.env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        execState.child = child;
        execState.pid = child.pid ?? null;
        if (child.pid) {
          this.db.updateJob(job.id, { pid: child.pid });
          updateLockChildPid(job.id, child.pid, this.lockPath);
        }

        const timeoutMs =
          Number(job.maxRuntimeMinutes || 0) > 0
            ? Number(job.maxRuntimeMinutes) * 60 * 1000
            : 0;
        const timer = timeoutMs
          ? setTimeout(() => {
              timedOut = true;
              writeLog(
                "system",
                `\n[timeout] Exceeded maxRuntimeMinutes=${job.maxRuntimeMinutes}; terminating process tree...\n`
              );
              killProcessTree(child.pid, child).catch(() => {});
            }, timeoutMs)
          : null;

        child.stdout?.on("data", (chunk) => {
          const s = chunk.toString("utf8");
          stdoutBuf += s;
          writeLog("stdout", s);
        });
        child.stderr?.on("data", (chunk) => {
          const s = chunk.toString("utf8");
          stderrBuf += s;
          writeLog("stderr", s);
        });

        child.on("error", (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        });
        child.on("close", (code) => {
          if (timer) clearTimeout(timer);
          resolve(code ?? 1);
        });
      });

      this.activeExecution = null;
      const finishedAt = new Date().toISOString();
      const durationMin = Number(((Date.now() - startMs) / 60000).toFixed(2));

      if (execState.cancelled) {
        const cancelledJob = this.db.updateJob(job.id, {
          status: "cancelled",
          stage: "cancelled",
          pid: null,
          errorMessage: execState.cancelReason || "Cancelled by operator",
          finishedAt,
        });
        this.emitEvent("job_update", cancelledJob);
        if (this.slack && (!job.dryRun || getConfig().slackNotifyDryRuns)) {
          await this.slack.notifyEvent("job_cancelled", {
            jobId: job.id,
            dryRun: Boolean(job.dryRun),
            projectId: project.id,
            projectName: project.name,
            mode: job.mode,
            durationMin,
          });
        }
        return;
      }

      if (timedOut) {
        throw new Error(`Job exceeded maxRuntimeMinutes (${job.maxRuntimeMinutes} min)`);
      }

      if (exitCode !== 0) {
        const tailErr = (stderrBuf || stdoutBuf).trim().split(/\r?\n/).slice(-10).join("\n");
        throw new Error(`Process exited with code ${exitCode}${tailErr ? `\n${tailErr}` : ""}`);
      }

      const parsed = adapter.parseResult({
        job: currentJob,
        project,
        stdout: stdoutBuf,
        stderr: stderrBuf,
        exitCode,
        cmdSpec,
      });

      if (Array.isArray(parsed.benchmarks) && parsed.benchmarks.length > 0) {
        for (const bm of parsed.benchmarks) {
          this.db.insertBenchmark({
            jobId: job.id,
            projectId: project.id,
            ...bm,
          });
        }
      }

      const finalStatus = parsed.skipped ? "skipped" : "succeeded";
      const finalJob = this.db.updateJob(job.id, {
        status: finalStatus,
        stage: parsed.skipped ? "skipped" : "complete",
        pid: null,
        summary: {
          ...parsed.summary,
          durationMin,
        },
        finishedAt,
      });

      const projUpdate = {
        lastServedAt: finishedAt,
        addGpuMinutes: job.dryRun || parsed.skipped ? 0 : durationMin,
      };
      if (parsed.promoted && parsed.championAfter) {
        projUpdate.championModel = parsed.championAfter;
      }
      this.db.updateProject(project.id, projUpdate);

      this.emitEvent("job_update", finalJob);
      this.emitEvent("queue_update", { completed: job.id, status: finalStatus });

      if (!job.dryRun && !parsed.skipped && job.mode === "train") {
        await this.prunerFn({ db: this.db, dryRun: false }).catch((err) => {
          writeLog("system", `[pruner warn] ${err?.message || err}\n`);
        });
      }

      if (this.slack && (!job.dryRun || getConfig().slackNotifyDryRuns)) {
        const challengerBm = parsed.benchmarks?.find((b) => b.role === "challenger");
        const bmSummary = challengerBm
          ? `Score: *${challengerBm.primaryScore}* | Passed: *${challengerBm.passed ? "YES" : "NO"}* | Promoted: *${parsed.promoted ? "YES" : "NO"}*`
          : null;
        await this.slack.notifyEvent(parsed.skipped ? "job_skipped" : "job_succeeded", {
          jobId: job.id,
          dryRun: Boolean(job.dryRun),
          projectId: project.id,
          projectName: project.name,
          mode: job.mode,
          modelName: parsed.modelName,
          championBefore: parsed.championBefore,
          championAfter: parsed.championAfter,
          promoted: parsed.promoted,
          durationMin,
          datasetSummary:
            parsed.summary?.sftRows !== undefined
              ? `SFT=${parsed.summary.sftRows}, DPO=${parsed.summary.dpoPairs ?? 0}`
              : undefined,
          benchmarkSummary: bmSummary,
        });
      }
    } catch (err) {
      this.activeExecution = null;
      const finishedAt = new Date().toISOString();
      const durationMin = Number(((Date.now() - startMs) / 60000).toFixed(2));
      const errMsg = err?.message || String(err);
      writeLog("system", `[error] ${errMsg}\n`);
      const failedJob = this.db.updateJob(job.id, {
        status: "failed",
        stage: "failed",
        pid: null,
        errorMessage: errMsg,
        finishedAt,
      });
      this.db.updateProject(project.id, { lastServedAt: finishedAt });
      this.emitEvent("job_update", failedJob);
      this.emitEvent("queue_update", { failed: job.id });

      if (this.slack && (!job.dryRun || getConfig().slackNotifyDryRuns)) {
        await this.slack.notifyEvent("job_failed", {
          jobId: job.id,
          dryRun: Boolean(job.dryRun),
          projectId: project.id,
          projectName: project.name,
          mode: job.mode,
          durationMin,
          errorMessage: errMsg,
        });
      }
    } finally {
      if (lockAcquired) {
        releaseLock(job.id, this.lockPath);
      } else {
        const curLock = readLock(this.lockPath);
        if (curLock?.jobId === job.id) {
          releaseLock(job.id, this.lockPath);
        }
      }
      await new Promise((resolve) => {
        if (logStream.closed || logStream.destroyed) return resolve();
        logStream.once("close", resolve);
        logStream.once("error", resolve);
        logStream.end();
      });
      this.running = false;
    }
  }
}
