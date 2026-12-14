import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_DB_PATH } from "./env.mjs";

function nowIso() {
  return new Date().toISOString();
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function createDb(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      runtime TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      schedule_json TEXT NOT NULL,
      budgets_json TEXT NOT NULL,
      min_vram_mb INTEGER NOT NULL DEFAULT 8000,
      min_ram_gb REAL NOT NULL DEFAULT 8,
      min_disk_gb REAL NOT NULL DEFAULT 15,
      requires_ollama INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL,
      champion_model TEXT,
      last_served_at TEXT,
      total_gpu_minutes REAL NOT NULL DEFAULT 0,
      last_scheduled_window TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      mode TEXT NOT NULL DEFAULT 'train',
      status TEXT NOT NULL DEFAULT 'queued',
      priority INTEGER NOT NULL DEFAULT 50,
      force_train INTEGER NOT NULL DEFAULT 0,
      dry_run INTEGER NOT NULL DEFAULT 0,
      max_sft_samples INTEGER,
      max_dpo_pairs INTEGER,
      max_epochs INTEGER,
      max_runtime_minutes INTEGER,
      trigger_source TEXT NOT NULL DEFAULT 'manual',
      dedupe_key TEXT,
      stage TEXT,
      pid INTEGER,
      log_path TEXT,
      summary_json TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_status_prio_created
      ON jobs(status, priority, created_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_project_created
      ON jobs(project_id, created_at);

    CREATE TABLE IF NOT EXISTS benchmarks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT,
      project_id TEXT NOT NULL REFERENCES projects(id),
      version INTEGER,
      model_name TEXT NOT NULL,
      champion_before TEXT,
      role TEXT NOT NULL DEFAULT 'challenger',
      primary_score REAL NOT NULL DEFAULT 0,
      passed INTEGER NOT NULL DEFAULT 0,
      promoted INTEGER NOT NULL DEFAULT 0,
      metrics_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_benchmarks_project_created
      ON benchmarks(project_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT,
      project_id TEXT,
      event_type TEXT NOT NULL,
      channel TEXT,
      status TEXT NOT NULL,
      response_json TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_created
      ON notifications(created_at DESC);

    CREATE TABLE IF NOT EXISTS telemetry_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gpu0_util REAL,
      gpu0_vram_used_mb REAL,
      gpu0_vram_total_mb REAL,
      gpu0_temp_c REAL,
      gpu1_util REAL,
      gpu1_vram_used_mb REAL,
      gpu1_vram_total_mb REAL,
      ram_used_gb REAL,
      ram_total_gb REAL,
      e_free_gb REAL,
      c_free_gb REAL,
      ollama_ok INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_telemetry_created
      ON telemetry_samples(created_at DESC);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  function mapProject(row) {
    if (!row) return null;
    const config = safeJsonParse(row.config_json, {});
    return {
      id: row.id,
      name: row.name,
      runtime: row.runtime,
      description: row.description,
      enabled: Boolean(row.enabled),
      schedule: safeJsonParse(row.schedule_json, { mode: "manual" }),
      budgets: safeJsonParse(row.budgets_json, {}),
      minVramMb: row.min_vram_mb,
      minRamGb: row.min_ram_gb,
      minDiskGb: row.min_disk_gb,
      requiresOllama: Boolean(row.requires_ollama),
      baseModel: config.baseModel || null,
      paths: config.paths || {},
      championModel: row.champion_model,
      lastServedAt: row.last_served_at,
      totalGpuMinutes: Number(row.total_gpu_minutes || 0),
      lastScheduledWindow: row.last_scheduled_window,
      updatedAt: row.updated_at,
    };
  }

  function mapJob(row) {
    if (!row) return null;
    return {
      id: row.id,
      projectId: row.project_id,
      mode: row.mode,
      status: row.status,
      priority: row.priority,
      forceTrain: Boolean(row.force_train),
      dryRun: Boolean(row.dry_run),
      maxSftSamples: row.max_sft_samples,
      maxDpoPairs: row.max_dpo_pairs,
      maxEpochs: row.max_epochs,
      maxRuntimeMinutes: row.max_runtime_minutes,
      triggerSource: row.trigger_source,
      dedupeKey: row.dedupe_key,
      stage: row.stage,
      pid: row.pid,
      logPath: row.log_path,
      summary: safeJsonParse(row.summary_json, null),
      errorMessage: row.error_message,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    };
  }

  function mapBenchmark(row) {
    if (!row) return null;
    return {
      id: row.id,
      jobId: row.job_id,
      projectId: row.project_id,
      version: row.version,
      modelName: row.model_name,
      championBefore: row.champion_before,
      role: row.role,
      primaryScore: Number(row.primary_score),
      passed: Boolean(row.passed),
      promoted: Boolean(row.promoted),
      metrics: safeJsonParse(row.metrics_json, {}),
      createdAt: row.created_at,
    };
  }

  return {
    raw: db,

    close() {
      db.close();
    },

    syncProjectsFromConfig(projectsArray) {
      const ts = nowIso();
      const selectStmt = db.prepare("SELECT id FROM projects WHERE id = ?");
      const insertStmt = db.prepare(`
        INSERT INTO projects (
          id, name, runtime, description, enabled, schedule_json, budgets_json,
          min_vram_mb, min_ram_gb, min_disk_gb, requires_ollama, config_json,
          champion_model, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const updateStmt = db.prepare(`
        UPDATE projects SET
          name = ?,
          runtime = ?,
          description = ?,
          min_vram_mb = ?,
          min_ram_gb = ?,
          min_disk_gb = ?,
          requires_ollama = ?,
          config_json = ?,
          updated_at = ?
        WHERE id = ?
      `);

      for (const p of projectsArray) {
        const configBlob = JSON.stringify({
          baseModel: p.baseModel || null,
          paths: p.paths || {},
        });
        const existing = selectStmt.get(p.id);
        if (!existing) {
          insertStmt.run(
            p.id,
            p.name,
            p.runtime,
            p.description || "",
            p.enabled === false ? 0 : 1,
            JSON.stringify(p.schedule || { mode: "manual" }),
            JSON.stringify(p.budgets || {}),
            p.minVramMb ?? 8500,
            p.minRamGb ?? 8,
            p.minDiskGb ?? 15,
            p.requiresOllama === false ? 0 : 1,
            configBlob,
            p.championModel || null,
            ts
          );
        } else {
          updateStmt.run(
            p.name,
            p.runtime,
            p.description || "",
            p.minVramMb ?? 8500,
            p.minRamGb ?? 8,
            p.minDiskGb ?? 15,
            p.requiresOllama === false ? 0 : 1,
            configBlob,
            ts,
            p.id
          );
        }
      }
      return this.listProjects();
    },

    listProjects() {
      const rows = db.prepare("SELECT * FROM projects ORDER BY id ASC").all();
      return rows.map(mapProject);
    },

    getProject(id) {
      const row = db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
      return mapProject(row);
    },

    updateProject(id, patch) {
      const existing = this.getProject(id);
      if (!existing) return null;

      const enabled =
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0;
      const schedule =
        patch.schedule !== undefined ? { ...existing.schedule, ...patch.schedule } : existing.schedule;
      const budgets =
        patch.budgets !== undefined ? { ...existing.budgets, ...patch.budgets } : existing.budgets;
      const championModel =
        patch.championModel !== undefined ? patch.championModel : existing.championModel;
      const lastServedAt =
        patch.lastServedAt !== undefined ? patch.lastServedAt : existing.lastServedAt;
      const lastScheduledWindow =
        patch.lastScheduledWindow !== undefined
          ? patch.lastScheduledWindow
          : existing.lastScheduledWindow;
      const addGpuMinutes = Number(patch.addGpuMinutes || 0);
      const totalGpuMinutes = Number((existing.totalGpuMinutes + addGpuMinutes).toFixed(2));

      db.prepare(`
        UPDATE projects SET
          enabled = ?,
          schedule_json = ?,
          budgets_json = ?,
          champion_model = ?,
          last_served_at = ?,
          total_gpu_minutes = ?,
          last_scheduled_window = ?,
          updated_at = ?
        WHERE id = ?
      `).run(
        enabled,
        JSON.stringify(schedule),
        JSON.stringify(budgets),
        championModel ?? null,
        lastServedAt ?? null,
        totalGpuMinutes,
        lastScheduledWindow ?? null,
        nowIso(),
        id
      );

      return this.getProject(id);
    },

    enqueueJob(input) {
      const project = this.getProject(input.projectId);
      if (!project) {
        throw new Error(`Unknown project: ${input.projectId}`);
      }

      const mode = input.mode || "train";
      const dedupeKey =
        input.dedupeKey ||
        (input.triggerSource === "scheduled"
          ? `sched:${project.id}:${mode}`
          : null);

      if (dedupeKey) {
        const activeDup = db
          .prepare(
            "SELECT * FROM jobs WHERE dedupe_key = ? AND status IN ('queued', 'running') LIMIT 1"
          )
          .get(dedupeKey);
        if (activeDup) {
          return { job: mapJob(activeDup), deduplicated: true };
        }
      }

      const id =
        input.id ||
        `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      const budgets = project.budgets || {};
      const createdAt = input.createdAt || nowIso();

      db.prepare(`
        INSERT INTO jobs (
          id, project_id, mode, status, priority, force_train, dry_run,
          max_sft_samples, max_dpo_pairs, max_epochs, max_runtime_minutes,
          trigger_source, dedupe_key, stage, log_path, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        project.id,
        mode,
        input.status || "queued",
        Number.isFinite(Number(input.priority)) ? Number(input.priority) : 50,
        input.forceTrain ? 1 : 0,
        input.dryRun ? 1 : 0,
        input.maxSftSamples ?? budgets.maxSftSamples ?? null,
        input.maxDpoPairs ?? budgets.maxDpoPairs ?? null,
        input.maxEpochs ?? budgets.maxEpochs ?? null,
        input.maxRuntimeMinutes ?? budgets.maxRuntimeMinutes ?? 240,
        input.triggerSource || "manual",
        dedupeKey,
        input.stage || (input.status === "queued" || !input.status ? "queued" : null),
        input.logPath || null,
        createdAt
      );

      return { job: this.getJob(id), deduplicated: false };
    },

    upsertHistoricalJob(record) {
      const existing = this.getJob(record.id);
      if (existing) return existing;
      db.prepare(`
        INSERT INTO jobs (
          id, project_id, mode, status, priority, force_train, dry_run,
          trigger_source, stage, summary_json, created_at, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.id,
        record.projectId,
        record.mode || "train",
        record.status || "succeeded",
        record.priority ?? 50,
        record.forceTrain ? 1 : 0,
        0,
        record.triggerSource || "history_import",
        record.stage || "complete",
        record.summary ? JSON.stringify(record.summary) : null,
        record.createdAt,
        record.startedAt || record.createdAt,
        record.finishedAt || record.createdAt
      );
      return this.getJob(record.id);
    },

    getJob(id) {
      const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
      return mapJob(row);
    },

    listJobs({ status = null, projectId = null, limit = 100 } = {}) {
      const clauses = [];
      const args = [];
      if (status) {
        if (Array.isArray(status)) {
          clauses.push(`status IN (${status.map(() => "?").join(", ")})`);
          args.push(...status);
        } else {
          clauses.push("status = ?");
          args.push(status);
        }
      }
      if (projectId) {
        clauses.push("project_id = ?");
        args.push(projectId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      args.push(Math.min(500, Math.max(1, Number(limit) || 100)));
      const rows = db
        .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...args);
      return rows.map(mapJob);
    },

    updateJob(id, patch) {
      const existing = this.getJob(id);
      if (!existing) return null;
      const summaryVal =
        patch.summary !== undefined
          ? patch.summary === null
            ? null
            : JSON.stringify(patch.summary)
          : existing.summary
          ? JSON.stringify(existing.summary)
          : null;

      db.prepare(`
        UPDATE jobs SET
          status = ?,
          priority = ?,
          stage = ?,
          pid = ?,
          log_path = ?,
          summary_json = ?,
          error_message = ?,
          started_at = ?,
          finished_at = ?
        WHERE id = ?
      `).run(
        patch.status !== undefined ? patch.status : existing.status,
        patch.priority !== undefined ? Number(patch.priority) : existing.priority,
        patch.stage !== undefined ? patch.stage : existing.stage,
        patch.pid !== undefined ? patch.pid : existing.pid,
        patch.logPath !== undefined ? patch.logPath : existing.logPath,
        summaryVal,
        patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage,
        patch.startedAt !== undefined ? patch.startedAt : existing.startedAt,
        patch.finishedAt !== undefined ? patch.finishedAt : existing.finishedAt,
        id
      );
      return this.getJob(id);
    },

    cancelJob(id, reason = "Cancelled by operator") {
      const existing = this.getJob(id);
      if (!existing) return null;
      if (existing.status === "queued") {
        return this.updateJob(id, {
          status: "cancelled",
          stage: "cancelled",
          errorMessage: reason,
          finishedAt: nowIso(),
        });
      }
      return existing;
    },

    setJobPriority(id, priority) {
      const existing = this.getJob(id);
      if (!existing) return null;
      return this.updateJob(id, { priority: Number(priority) });
    },

    markOrphanedRunningJobsFailed() {
      const rows = db.prepare("SELECT id FROM jobs WHERE status = 'running'").all();
      const ts = nowIso();
      const stmt = db.prepare(`
        UPDATE jobs SET
          status = 'failed',
          stage = 'orphaned',
          pid = NULL,
          error_message = 'Daemon restarted while job was running',
          finished_at = ?
        WHERE id = ?
      `);
      for (const r of rows) {
        stmt.run(ts, r.id);
      }
      return rows.map((r) => r.id);
    },

    insertBenchmark(row) {
      const res = db
        .prepare(`
          INSERT INTO benchmarks (
            job_id, project_id, version, model_name, champion_before,
            role, primary_score, passed, promoted, metrics_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          row.jobId || null,
          row.projectId,
          row.version ?? null,
          row.modelName,
          row.championBefore || null,
          row.role || "challenger",
          Number(row.primaryScore || 0),
          row.passed ? 1 : 0,
          row.promoted ? 1 : 0,
          JSON.stringify(row.metrics || {}),
          row.createdAt || nowIso()
        );
      const inserted = db
        .prepare("SELECT * FROM benchmarks WHERE id = ?")
        .get(res.lastInsertRowid);
      return mapBenchmark(inserted);
    },

    benchmarkExists({ jobId = null, projectId, modelName, role, createdAt }) {
      if (jobId) {
        const hit = db
          .prepare(
            "SELECT id FROM benchmarks WHERE job_id = ? AND project_id = ? AND model_name = ? AND role = ? LIMIT 1"
          )
          .get(jobId, projectId, modelName, role || "challenger");
        return Boolean(hit);
      }
      const hit = db
        .prepare(
          "SELECT id FROM benchmarks WHERE project_id = ? AND model_name = ? AND created_at = ? LIMIT 1"
        )
        .get(projectId, modelName, createdAt);
      return Boolean(hit);
    },

    listBenchmarks({ projectId = null, limit = 100 } = {}) {
      const args = [];
      let where = "";
      if (projectId) {
        where = "WHERE project_id = ?";
        args.push(projectId);
      }
      args.push(Math.min(500, Math.max(1, Number(limit) || 100)));
      const rows = db
        .prepare(`SELECT * FROM benchmarks ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(...args);
      return rows.map(mapBenchmark);
    },

    insertNotification(row) {
      const res = db
        .prepare(`
          INSERT INTO notifications (
            job_id, project_id, event_type, channel, status,
            response_json, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          row.jobId || null,
          row.projectId || null,
          row.eventType,
          row.channel || null,
          row.status,
          row.response ? JSON.stringify(row.response) : null,
          row.errorMessage || null,
          row.createdAt || nowIso()
        );
      return db.prepare("SELECT * FROM notifications WHERE id = ?").get(res.lastInsertRowid);
    },

    listNotifications(limit = 50) {
      const rows = db
        .prepare("SELECT * FROM notifications ORDER BY id DESC LIMIT ?")
        .all(Math.min(200, Math.max(1, Number(limit) || 50)));
      return rows.map((r) => ({
        id: r.id,
        jobId: r.job_id,
        projectId: r.project_id,
        eventType: r.event_type,
        channel: r.channel,
        status: r.status,
        response: safeJsonParse(r.response_json, null),
        errorMessage: r.error_message,
        createdAt: r.created_at,
      }));
    },

    insertTelemetry(s) {
      db.prepare(`
        INSERT INTO telemetry_samples (
          gpu0_util, gpu0_vram_used_mb, gpu0_vram_total_mb, gpu0_temp_c,
          gpu1_util, gpu1_vram_used_mb, gpu1_vram_total_mb,
          ram_used_gb, ram_total_gb, e_free_gb, c_free_gb, ollama_ok, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        s.gpu0Util ?? null,
        s.gpu0VramUsedMb ?? null,
        s.gpu0VramTotalMb ?? null,
        s.gpu0TempC ?? null,
        s.gpu1Util ?? null,
        s.gpu1VramUsedMb ?? null,
        s.gpu1VramTotalMb ?? null,
        s.ramUsedGb ?? null,
        s.ramTotalGb ?? null,
        s.eFreeGb ?? null,
        s.cFreeGb ?? null,
        s.ollamaOk ? 1 : 0,
        s.createdAt || nowIso()
      );
    },

    pruneOldTelemetry(hours = 24) {
      const cutoff = new Date(Date.now() - hours * 3600 * 1000).toISOString();
      db.prepare("DELETE FROM telemetry_samples WHERE created_at < ?").run(cutoff);
    },

    listTelemetry(limit = 120) {
      return db
        .prepare("SELECT * FROM telemetry_samples ORDER BY id DESC LIMIT ?")
        .all(Math.min(1000, Math.max(1, Number(limit) || 120)));
    },

    getSetting(key, fallback = null) {
      const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
      if (!row) return fallback;
      return safeJsonParse(row.value, row.value);
    },

    setSetting(key, value) {
      const encoded = typeof value === "string" ? value : JSON.stringify(value);
      db.prepare(`
        INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, encoded, nowIso());
      return value;
    },

    getAllSettings() {
      const rows = db.prepare("SELECT key, value, updated_at FROM settings").all();
      const out = {};
      for (const r of rows) {
        out[r.key] = safeJsonParse(r.value, r.value);
      }
      return out;
    },
  };
}
