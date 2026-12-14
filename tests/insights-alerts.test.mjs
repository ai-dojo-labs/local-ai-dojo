import test from "node:test";
import assert from "node:assert/strict";
import { evaluateAlerts } from "../src/alerts.mjs";
import { runKind, learnedMinutes } from "../src/calendar.mjs";
import { classifyCandidate, parseTypeperf, dedupeTimes } from "../src/insights.mjs";

const now = Date.parse("2026-12-12T20:00:00Z");
const run = (over = {}) => ({ id: "assistant-grpo-v2", title: "GRPO", gpu: "3060", startedAt: "2026-12-12T19:55:00Z", alive: true, ...over });

test("alerts: fresh start, then finish, then no repeat", () => {
  let st = {};
  let r = evaluateAlerts(st, { externalRuns: [run()] }, { now });
  assert.deepEqual(r.alerts.map((a) => a.type), ["run_started"]);
  r = evaluateAlerts(r.state, { externalRuns: [run({ alive: false, exitCode: 0 })] }, { now });
  assert.deepEqual(r.alerts.map((a) => a.type), ["run_finished"]);
  r = evaluateAlerts(r.state, { externalRuns: [run({ alive: false, exitCode: 0 })] }, { now });
  assert.equal(r.alerts.length, 0);
});

test("alerts: failure, old runs and restarts", () => {
  const old = run({ startedAt: "2026-12-12T10:00:00Z" });
  let r = evaluateAlerts({}, { externalRuns: [old] }, { now });
  assert.equal(r.alerts.length, 0, "a run already going when the server starts is not 'started'");
  r = evaluateAlerts(r.state, { externalRuns: [{ ...old, alive: false, exitCode: 1 }] }, { now });
  assert.equal(r.alerts[0].type, "run_failed");

  const crash = { lastBootAt: "2026-12-12T13:56:31Z", unexpectedShutdowns: ["2026-12-12T13:56:42Z"] };
  r = evaluateAlerts({ lastBootAt: "2026-12-11T08:00:00Z" }, { crash }, { now });
  assert.equal(r.alerts[0].type, "unexpected_restart");
  r = evaluateAlerts(r.state, { crash }, { now });
  assert.equal(r.alerts.length, 0);
});

test("alerts: promotion, sustained GPU heat with cooldown, low disk", () => {
  let r = evaluateAlerts({ champion: "qwen3.5" }, { champion: "chat-assistant:v2" }, { now });
  assert.deepEqual(r.alerts[0], { type: "promotion", from: "qwen3.5", to: "chat-assistant:v2" });
  const hot = { gpus: [{ name: "RTX 3060", temperatureC: 90 }] };
  r = evaluateAlerts({}, hot, { now });
  assert.equal(r.alerts.length, 0, "not yet sustained");
  r = evaluateAlerts(r.state, hot, { now: now + 4 * 60_000 });
  assert.equal(r.alerts[0].type, "gpu_hot");
  r = evaluateAlerts(r.state, hot, { now: now + 6 * 60_000 });
  assert.equal(r.alerts.length, 0, "cooldown");
  r = evaluateAlerts({}, { disks: [{ drive: "E:\\", freeGb: 20, totalGb: 655 }] }, { now });
  assert.equal(r.alerts[0].type, "disk_low");
});

test("learned durations by step kind", () => {
  assert.equal(runKind("assistant-grpo-v2"), "assistant-grpo");
  assert.equal(runKind("assistant-eval-v1-memory"), "assistant-eval-memory");
  assert.equal(runKind("assistant-eval-r2"), "assistant-eval");
  const d = [10, 50, 20, 30].map((minutes) => ({ kind: "assistant-grpo", minutes }));
  assert.equal(learnedMinutes("assistant-grpo", d), 30);
  assert.equal(learnedMinutes("other", d), null);
});

test("cleanup candidates, typeperf parsing, crash dedupe", () => {
  assert.equal(classifyCandidate("chat-assistant-v1-f16.gguf", "", false).kind, "f16-gguf");
  assert.equal(classifyCandidate("checkpoint-188", "", true).kind, "checkpoint");
  assert.equal(classifyCandidate("v1-aborted-english-only", "", true).kind, "aborted");
  assert.equal(classifyCandidate("sft-adapter", "", true), null);
  const csv = '"(PDH-CSV 4.0)","\\\\x\\a","\\\\x\\b","\\\\x\\c","\\\\x\\d"\r\n"12/12/2026 19:00:00.000","100","2000000","25.5","1"\r\n';
  assert.deepEqual(parseTypeperf(csv), { readBps: 100, writeBps: 2000000, idlePct: 25.5, queue: 1 });
  assert.deepEqual(dedupeTimes(["2026-12-12T13:56:42Z", "2026-12-12T13:57:21Z", "2026-12-03T08:14:27Z"]), ["2026-12-12T13:56:42Z", "2026-12-03T08:14:27Z"]);
});

test("finished runs stay 3 days, then are dropped", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { computeExternalRuns, pruneExternalRuns, externalRunNotices } = await import("../src/external-runs.mjs");
  const file = path.join(os.tmpdir(), `ext-${process.pid}.json`);
  const now = Date.parse("2026-12-12T20:00:00Z");
  fs.writeFileSync(file, JSON.stringify([
    { id: "a", title: "A", pid: 1, gpu: "3060", startedAt: "2026-12-11T10:00:00Z", endedAt: "2026-12-11T10:48:00Z", exitCode: 0 },
    { id: "b", title: "B", pid: 2, gpu: "3060", startedAt: "2026-12-08T10:00:00Z", endedAt: "2026-12-08T11:00:00Z", exitCode: 0 },
  ]));
  const runs = computeExternalRuns({ file, now, pidChecker: () => false });
  assert.deepEqual(runs.map((r) => r.id), ["a"]);
  assert.match(externalRunNotices(runs)[0].detail, /took 48 min/);
  assert.equal(pruneExternalRuns({ file, now }), 1);
  fs.rmSync(file);
});

test("a tqdm run whose process died mid-way shows as stopped, not finished", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { computeExternalRuns, externalRunNotices } = await import("../src/external-runs.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ext-inc-"));
  const log = path.join(dir, "run.log");
  fs.writeFileSync(log, " 17%|#6        | 25/150 [41:26<2:47:09, 80.24s/it]\n");
  const file = path.join(dir, "runs.json");
  fs.writeFileSync(file, JSON.stringify([{ id: "g", title: "GRPO", pid: 9, gpu: "3060", logPath: log, progress: "tqdm", startedAt: "2026-12-12T19:00:00Z" }]));
  const [r] = computeExternalRuns({ file, now: Date.now(), pidChecker: () => false });
  assert.equal(r.incomplete, "25/150");
  const [n] = externalRunNotices([r]);
  assert.equal(n.level, "warn");
  assert.match(n.title, /— stopped$/);
  assert.match(n.detail, /at 25\/150/);
  assert.equal(n.running, false);
  fs.rmSync(dir, { recursive: true });
});

test("a run that vanished across a reboot is a failure, not a finish", () => {
  const r0 = run({ startedAt: "2026-12-12T19:13:00Z" });
  let r = evaluateAlerts({}, { externalRuns: [r0] }, { now });
  r = evaluateAlerts(r.state, { externalRuns: [{ ...r0, alive: false }], crash: { lastBootAt: "2026-12-12T19:50:00Z" } }, { now });
  assert.equal(r.alerts.find((a) => a.type.startsWith("run_")).type, "run_failed");
});
