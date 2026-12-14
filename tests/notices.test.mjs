import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb } from "../src/db.mjs";
import { computeReadiness, computeSystemNotices, extractNotReadyReason } from "../src/notices.mjs";

test("extractNotReadyReason skips script echoes and returns the real reason", () => {
  const log = [
    '  echo "[trainer] NOT READY: python venv is missing"',
    "[trainer] NOT READY: python venv is missing on host",
  ].join("\n");
  assert.equal(extractNotReadyReason(log), "python venv is missing on host");
  assert.equal(extractNotReadyReason("all good"), null);
});

test("computeReadiness uses each project's latest dry run", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-notices-"));
  const db = createDb(path.join(dir, "t.db"));
  try {
    const fake = {
      listJobs: () => [
        { id: "j2", projectId: "a", dryRun: true, status: "failed", errorMessage: "exit 2", finishedAt: "2026-12-10T10:00:00Z" },
        { id: "j1", projectId: "a", dryRun: true, status: "succeeded", finishedAt: "2026-12-09T10:00:00Z" },
        { id: "j3", projectId: "b", dryRun: true, status: "succeeded", finishedAt: "2026-12-10T10:00:00Z" },
      ],
    };
    fs.writeFileSync(path.join(dir, "j2.log"), "[x] NOT READY: venv missing\n");
    const r = computeReadiness(fake, [{ id: "a" }, { id: "b" }, { id: "c" }], { logsDir: dir });
    assert.equal(r.a.state, "not_ready");
    assert.equal(r.a.reason, "venv missing");
    assert.equal(r.b.state, "ready");
    assert.equal(r.c.state, "unknown");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("computeSystemNotices flags low disk space and high GPU temperature", () => {
  const low = computeSystemNotices({ disks: { c: { freeGb: 3 }, e: { freeGb: 200 } } });
  assert.equal(low.length, 1);
  assert.equal(low[0].level, "error");
  assert.deepEqual(computeSystemNotices({ disks: { c: { freeGb: 75 }, e: { freeGb: 139 } } }), []);

  const hot = computeSystemNotices({
    disks: { c: { freeGb: 75 }, e: { freeGb: 139 } },
    trainingGpu: { temperatureC: 88 },
  });
  assert.equal(hot.length, 1);
  assert.equal(hot[0].level, "warn");
  assert.match(hot[0].title, /88°C/);
});
