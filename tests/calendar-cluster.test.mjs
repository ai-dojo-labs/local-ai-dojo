import test from "node:test";
import assert from "node:assert/strict";
import { buildCalendar, scheduleOccurrences } from "../src/calendar.mjs";
import { buildClusterView, parseSshProbe, parseTailscale } from "../src/cluster.mjs";
import { parseTqdmProgress } from "../src/external-runs.mjs";

const H = 3_600_000;

test("weekly schedule yields one slot per matching weekday", () => {
  const from = new Date(2026, 11, 12, 10, 0).getTime(); // Sat 12 Dec 2026, 10:00 local
  const slots = scheduleOccurrences({ mode: "weekly", dayOfWeek: 4, hour: 3, minute: 0 }, from, from + 14 * 24 * H);
  assert.equal(slots.length, 2);
  for (const t of slots) {
    const d = new Date(t);
    assert.equal(d.getDay(), 4);
    assert.equal(d.getHours(), 3);
  }
  assert.deepEqual(scheduleOccurrences({ mode: "manual" }, from, from + 7 * 24 * H), []);
});

test("planned steps chain after the runs they wait for; queue waits for a busy 3060", () => {
  const now = new Date(2026, 11, 12, 12, 0).getTime();
  const cal = buildCalendar({
    now,
    projects: [{ id: "p", name: "P", enabled: true, schedule: { mode: "manual" } }],
    externalRuns: [
      { id: "train", projectId: "p", title: "Train", gpu: "3060", alive: true, startedAt: new Date(now - H).toISOString(), estimatedEnd: new Date(now + 2 * H).toISOString() },
    ],
    planned: [
      { id: "b", title: "Step B", after: ["a"], estimatedMinutes: 30 },
      { id: "a", title: "Step A", after: ["train"], estimatedMinutes: 60 },
    ],
    orderedQueue: [{ id: 7, projectId: "p", mode: "eval_only", dryRun: false }],
  });
  const byId = Object.fromEntries(cal.events.map((e) => [e.id, e]));
  assert.equal(Date.parse(byId["plan-a"].start), now + 2 * H);
  assert.equal(Date.parse(byId["plan-b"].start), now + 3 * H);
  assert.equal(Date.parse(byId["job-7"].start), now + 2 * H, "queued job starts when the external 3060 run ends");
  assert.equal(cal.upcoming[0].status, "running");
});

test("tqdm progress exposes remaining seconds and ignores weight loading bars", () => {
  const p = parseTqdmProgress("Loading weights: 50%|##| 200/399 [01:00<01:00, 3it/s]\r 12%|#| 45/376 [25:31<3:07:44, 34.04s/it]");
  assert.equal(p.remainingSec, 3 * 3600 + 7 * 60 + 44);
  assert.match(p.label, /^45\/376/);
});

test("cluster totals count only online, reporting machines", () => {
  const peers = parseTailscale({
    Self: { DNSName: "desk.tailnet.ts.net.", HostName: "DESK", OS: "windows", TailscaleIPs: ["100.1.1.1"] },
    Peer: {
      a: { DNSName: "box.tailnet.ts.net.", HostName: "box", OS: "linux", Online: true, TailscaleIPs: ["100.1.1.2"] },
      b: { DNSName: "lap.tailnet.ts.net.", HostName: "LAP", OS: "windows", Online: false, LastSeen: "2026-12-11T23:10:00Z" },
    },
  });
  const box = parseSshProbe("4 @@ Celeron @@ 16000000000 15000000000 @@ 500000000000 400000000000 @@ 1.00 @@ 7200.5 @@ 0");
  assert.equal(box.cpu.threads, 4);
  assert.equal(box.cpu.loadPct, 25);
  const view = buildClusterView(
    peers,
    [
      { match: "desk", label: "Desk", probe: "local" },
      { match: "box", label: "Box", probe: "ssh" },
      { match: "lap", label: "Lap", probe: "none" },
    ],
    {
      desk: { ok: true, data: { cpu: { threads: 32 }, ram: { totalGb: 32, usedGb: 20 }, gpus: [{ totalGb: 12, usedGb: 6 }], storage: [{ totalGb: 100, freeGb: 50 }] } },
      box: { ok: true, data: box },
    }
  );
  assert.equal(view.totals.onlineCompute, 2);
  assert.equal(view.totals.totalCompute, 3);
  assert.equal(view.totals.cpuThreads, 36);
  assert.equal(view.totals.gpu.totalGb, 12);
  assert.equal(view.nodes.find((n) => n.id === "lap").online, false);
});
