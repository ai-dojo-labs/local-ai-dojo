import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createDb } from "../src/db.mjs";
import { loadProjectsConfig } from "../src/env.mjs";
import {
  acquireLock,
  cleanupStaleLock,
  readLock,
  releaseLock,
} from "../src/lock.mjs";
import {
  TrainingScheduler,
  checkScheduledProjects,
  selectNextJob,
} from "../src/scheduler.mjs";

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-sched-test-"));
  const db = createDb(path.join(dir, "test.db"));
  db.syncProjectsFromConfig(loadProjectsConfig());
  return { dir, db };
}

test("selectNextJob enforces fair round-robin across projects", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const projectsById = new Map([
    [
      "domain-writer",
      { id: "domain-writer", enabled: true, lastServedAt: "2026-12-10T11:50:00Z" },
    ],
    [
      "chat-assistant",
      { id: "chat-assistant", enabled: true, lastServedAt: "2026-12-10T10:00:00Z" },
    ],
    ["code-reviewer", { id: "code-reviewer", enabled: true, lastServedAt: null }],
  ]);

  const queuedJobs = [
    {
      id: "j1",
      projectId: "domain-writer",
      status: "queued",
      priority: 50,
      createdAt: "2026-12-10T11:40:00Z",
    },
    {
      id: "j2",
      projectId: "chat-assistant",
      status: "queued",
      priority: 50,
      createdAt: "2026-12-10T11:45:00Z",
    },
    {
      id: "j3",
      projectId: "code-reviewer",
      status: "queued",
      priority: 50,
      createdAt: "2026-12-10T11:55:00Z",
    },
  ];

  // Never-served project (code-reviewer) wins first even though queued latest
  const first = selectNextJob({ queuedJobs, projectsById, nowMs: now });
  assert.equal(first.id, "j3");

  // Next, chat-assistant (served at 10:00) beats domain-writer (served at 11:50)
  const second = selectNextJob({
    queuedJobs: queuedJobs.filter((j) => j.id !== "j3"),
    projectsById,
    nowMs: now,
  });
  assert.equal(second.id, "j2");
});

test("selectNextJob applies priority aging to prevent starvation", () => {
  const now = Date.parse("2026-12-10T20:00:00Z");
  const projectsById = new Map([
    [
      "domain-writer",
      { id: "domain-writer", enabled: true, lastServedAt: "2026-12-10T19:00:00Z" },
    ],
    [
      "code-reviewer",
      { id: "code-reviewer", enabled: true, lastServedAt: "2026-12-10T19:30:00Z" },
    ],
  ]);

  const queuedJobs = [
    {
      id: "fresh_normal",
      projectId: "domain-writer",
      status: "queued",
      priority: 50,
      createdAt: "2026-12-10T19:50:00Z",
    },
    {
      id: "old_low",
      projectId: "code-reviewer",
      status: "queued",
      priority: 30,
      // Waiting 18 hours -> +30 aging => effective priority 60 > 50!
      createdAt: "2026-12-10T02:00:00Z",
    },
  ];

  const picked = selectNextJob({ queuedJobs, projectsById, nowMs: now });
  assert.equal(picked.id, "old_low");
});

test("checkScheduledProjects deduplicates within the scheduled window", () => {
  const { dir, db } = makeTempDb();
  try {
    // Sunday 03:15 local time matches domain-writer weekly schedule (dayOfWeek=0, hour=3)
    const sunday315 = new Date(2026, 11, 6, 3, 15, 0); // Dec 6 2026 is Sunday
    const first = checkScheduledProjects(db, sunday315);
    assert.equal(first.length, 1);
    assert.equal(first[0].projectId, "domain-writer");

    const second = checkScheduledProjects(db, new Date(2026, 11, 6, 3, 45, 0));
    assert.equal(second.length, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stale lock recovery cleans dead PIDs and keeps live PIDs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-lock-test-"));
  const lockPath = path.join(dir, "gpu-3060.lock.json");
  try {
    const res1 = acquireLock(
      { jobId: "job1", projectId: "domain-writer", childPid: 999999 },
      lockPath,
      { pidChecker: () => true }
    );
    assert.equal(res1.acquired, true);

    // Dead PIDs -> cleaned automatically
    const cleanDead = cleanupStaleLock(lockPath, { pidChecker: () => false });
    assert.equal(cleanDead.cleared, true);
    assert.equal(readLock(lockPath), null);

    // Live PID -> preserved and second acquire blocked
    acquireLock(
      { jobId: "job2", projectId: "chat-assistant", childPid: process.pid },
      lockPath,
      { pidChecker: () => true }
    );
    const blocked = acquireLock(
      { jobId: "job3", projectId: "domain-writer" },
      lockPath,
      { pidChecker: () => true }
    );
    assert.equal(blocked.acquired, false);
    assert.equal(blocked.holder.jobId, "job2");
    releaseLock("job2", lockPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler pause, resume, and orphan recovery work cleanly", async () => {
  const { dir, db } = makeTempDb();
  const lockPath = path.join(dir, "gpu.lock.json");
  const logsDir = path.join(dir, "logs");
  try {
    const { job } = db.enqueueJob({
      projectId: "domain-writer",
      status: "running",
      dryRun: true,
    });
    const scheduler = new TrainingScheduler({
      db,
      lockPath,
      logsDir,
      pollIntervalMs: 60000,
      telemetryIntervalMs: 60000,
      hardwareFn: async () => ({}),
    });

    const orphaned = db.markOrphanedRunningJobsFailed();
    assert.deepEqual(orphaned, [job.id]);
    assert.equal(db.getJob(job.id).status, "failed");

    scheduler.pause();
    assert.equal(scheduler.paused, true);
    assert.equal(db.getSetting("queue_paused"), true);
    scheduler.resume();
    assert.equal(scheduler.paused, false);
    assert.equal(db.getSetting("queue_paused"), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler enforces timeout cancellation and releases RTX 3060 lock", async () => {
  const { dir, db } = makeTempDb();
  const lockPath = path.join(dir, "gpu.lock.json");
  const logsDir = path.join(dir, "logs");
  try {
    const scheduler = new TrainingScheduler({
      db,
      lockPath,
      logsDir,
      pollIntervalMs: 60000,
      telemetryIntervalMs: 60000,
      preflightFn: async () => ({ ok: true, checks: [] }),
      prunerFn: async () => ({}),
      hardwareFn: async () => ({}),
      spawnFn: () =>
        spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        }),
    });

    const { job } = db.enqueueJob({
      projectId: "domain-writer",
      dryRun: true,
      maxRuntimeMinutes: 0.008, // ~480 ms
    });
    const project = db.getProject("domain-writer");
    await scheduler.executeJob(job, project);

    const after = db.getJob(job.id);
    assert.equal(after.status, "failed");
    assert.match(after.errorMessage || "", /maxRuntimeMinutes/i);
    assert.equal(readLock(lockPath), null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
