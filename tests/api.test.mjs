import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb } from "../src/db.mjs";
import { loadProjectsConfig } from "../src/env.mjs";
import { createSlackService } from "../src/slack.mjs";
import { TrainingScheduler } from "../src/scheduler.mjs";
import { createApp } from "../src/server.mjs";

test("HTTP API serves dashboard, projects, queue lifecycle, benchmarks, and prune dry-run", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-api-test-"));
  const db = createDb(path.join(dir, "api.db"));
  db.syncProjectsFromConfig(loadProjectsConfig());
  const slack = createSlackService({ db });

  const scheduler = new TrainingScheduler({
    db,
    slack,
    lockPath: path.join(dir, "gpu.lock.json"),
    logsDir: path.join(dir, "logs"),
    pollIntervalMs: 60000,
    telemetryIntervalMs: 60000,
    hardwareFn: async () => ({
      trainingGpu: { name: "RTX 3060", memoryUsedMb: 400, memoryTotalMb: 12288, memoryFreeMb: 11888 },
      inferenceGpu: { name: "RTX 2080", memoryUsedMb: 0, memoryTotalMb: 8192, memoryFreeMb: 8192 },
      ram: { totalGb: 32, usedGb: 10, freeGb: 22, usedPct: 31 },
      disks: { e: { freeGb: 200, totalGb: 655 }, c: { freeGb: 2.3, totalGb: 215 } },
      ollama: { ok: true, version: "0.18", modelsCount: 10, loadedModels: [] },
    }),
  });
  // Pause scheduler so enqueued test job stays queued for cancel/priority checks
  scheduler.pause();

  const server = createApp({
    db,
    scheduler,
    slack,
    hardwareFn: async () => ({
      trainingGpu: { name: "RTX 3060", memoryUsedMb: 400, memoryTotalMb: 12288, memoryFreeMb: 11888 },
      inferenceGpu: { name: "RTX 2080", memoryUsedMb: 0, memoryTotalMb: 8192, memoryFreeMb: 8192 },
      ram: { totalGb: 32, usedGb: 10, freeGb: 22, usedPct: 31 },
      disks: { e: { freeGb: 200, totalGb: 655 }, c: { freeGb: 2.3, totalGb: 215 } },
      ollama: { ok: true, version: "0.18", modelsCount: 10, loadedModels: [] },
    }),
    prunerFn: async ({ dryRun }) => ({ dryRun, freedBytes: 0, freedGb: 0, deletedCount: 0, deletedPaths: [] }),
    storageFn: () => ({ caches: {}, outputs: {}, drives: {} }),
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.paused, true);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes("Local AI Dojo"));

    const projs = await fetch(`${base}/api/projects`).then((r) => r.json());
    assert.equal(projs.projects.length, 2);

    const enq = await fetch(`${base}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "chat-assistant", dryRun: true }),
    }).then((r) => r.json());
    assert.equal(enq.job.projectId, "chat-assistant");
    assert.equal(enq.job.status, "queued");

    const prio = await fetch(`${base}/api/jobs/${enq.job.id}/priority`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ priority: 85 }),
    }).then((r) => r.json());
    assert.equal(prio.job.priority, 85);

    const cancelled = await fetch(`${base}/api/jobs/${enq.job.id}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "unit test" }),
    }).then((r) => r.json());
    assert.equal(cancelled.job.status, "cancelled");

    const pruneRes = await fetch(`${base}/api/prune`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    }).then((r) => r.json());
    assert.equal(pruneRes.dryRun, true);

    const bm = await fetch(`${base}/api/benchmarks`).then((r) => r.json());
    assert.ok(Array.isArray(bm.benchmarks));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
