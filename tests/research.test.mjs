import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RESEARCH_STRATEGIES,
  appendJsonl,
  checkNoveltyAndLeakage,
  createInitialResearchState,
  getResearchSummary,
  quarantineBatch,
  readJsonl,
  recordCuratedBatch,
  saveResearchState,
  selectNextStrategy,
  setProjectWeakSpots,
} from "../src/research.mjs";
import { createDb } from "../src/db.mjs";
import { createSlackService } from "../src/slack.mjs";
import { TrainingScheduler } from "../src/scheduler.mjs";
import { createApp } from "../src/server.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tc-research-test-"));
}

test("strategy rotation enforces 3-run cooldown and covers all distinct methods", () => {
  const state = createInitialResearchState();
  const count = RESEARCH_STRATEGIES["chat-assistant"].length;
  const seen = [];

  for (let i = 0; i < count; i += 1) {
    const pick = selectNextStrategy(state, "chat-assistant");
    assert.ok(pick?.selected, "should pick a strategy");
    const last3 = state.projects["chat-assistant"].strategyHistory.slice(-3);
    assert.equal(
      last3.includes(pick.selected.id),
      false,
      `strategy ${pick.selected.id} should not be in cooldown window ${JSON.stringify(last3)}`
    );
    seen.push(pick.selected.id);
    recordCuratedBatch(state, {
      batchId: `b-${i}`,
      projectId: "chat-assistant",
      strategyId: pick.selected.id,
      strategyName: pick.selected.name,
      sftAdded: 2,
      dpoAdded: 1,
    });
  }

  assert.equal(new Set(seen).size, count);
});

test("strategy rotation prioritizes active eval weak spots outside cooldown", () => {
  const tmp = makeTempDir();
  const statePath = path.join(tmp, "state.json");
  const initial = createInitialResearchState();
  saveResearchState(initial, statePath);

  setProjectWeakSpots({
    projectId: "chat-assistant",
    weakSpots: [{ tag: "memory", description: "Long-term memory contradiction missed" }],
    statePath,
  });

  const pick = selectNextStrategy(
    JSON.parse(fs.readFileSync(statePath, "utf8")),
    "chat-assistant"
  );
  assert.equal(pick.selected.id, "memory-update-and-abstain");
  assert.equal(pick.weakSpotMatched, true);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("novelty gate blocks exact, near-duplicate Arabic/English, and held-out eval leakage", () => {
  const leak = checkNoveltyAndLeakage({
    projectId: "domain-writer",
    topicText: "How distributed teams cut onboarding time with automated runbooks",
    existingTopics: [],
  });
  assert.equal(leak.ok, false);
  assert.equal(leak.reason, "held_out_eval_leakage");

  const arDup = checkNoveltyAndLeakage({
    projectId: "domain-writer",
    topicText: "مقارنة نماذج الذكاء الاصطناعي المحلية للعمل الخاص",
    existingTopics: ["مقارنة نماذج الذكاء الاصطناعي المحلية للعمل الخاص"],
  });
  assert.equal(arDup.ok, false);
  assert.equal(arDup.reason, "exact_duplicate_topic");

  const novel = checkNoveltyAndLeakage({
    projectId: "domain-writer",
    topicText: "Designing repeatable evaluation suites for quantized 8B models on consumer GPUs",
    existingTopics: ["مقارنة نماذج الذكاء الاصطناعي المحلية للعمل الخاص"],
  });
  assert.equal(novel.ok, true);
});

test("quarantineBatch moves only targeted batch rows out of active curated JSONL", () => {
  const tmp = makeTempDir();
  const statePath = path.join(tmp, "state.json");
  const curatedPaths = {
    "chat-assistant": {
      sft: path.join(tmp, "sft.jsonl"),
      dpo: path.join(tmp, "dpo.jsonl"),
      quarantineDir: path.join(tmp, "quarantined"),
    },
  };

  appendJsonl(curatedPaths["chat-assistant"].sft, [
    { id: "keep-1", batchId: "batch-good", messages: [] },
    { id: "drop-1", batchId: "batch-bad", messages: [] },
    { id: "drop-2", meta: { batchId: "batch-bad" }, messages: [] },
  ]);
  appendJsonl(curatedPaths["chat-assistant"].dpo, [
    { id: "dpo-drop", batchId: "batch-bad", prompt: "p", chosen: "c", rejected: "r" },
  ]);

  const state = createInitialResearchState();
  recordCuratedBatch(state, {
    batchId: "batch-good",
    projectId: "chat-assistant",
    strategyId: "relative-iso-time-math",
    sftAdded: 1,
    dpoAdded: 0,
  });
  recordCuratedBatch(state, {
    batchId: "batch-bad",
    projectId: "chat-assistant",
    strategyId: "memory-update-and-abstain",
    sftAdded: 2,
    dpoAdded: 1,
  });
  saveResearchState(state, statePath);

  const res = quarantineBatch({
    batchId: "batch-bad",
    reason: "Score dropped from 92 to 81",
    statePath,
    curatedPaths,
  });

  assert.equal(res.ok, true);
  assert.equal(res.moved.sft, 2);
  assert.equal(res.moved.dpo, 1);
  assert.equal(readJsonl(curatedPaths["chat-assistant"].sft).length, 1);
  assert.equal(readJsonl(curatedPaths["chat-assistant"].sft)[0].id, "keep-1");
  assert.equal(readJsonl(curatedPaths["chat-assistant"].dpo).length, 0);
  assert.equal(
    readJsonl(path.join(curatedPaths["chat-assistant"].quarantineDir, "batch-bad.sft.jsonl"))
      .length,
    2
  );

  const summary = getResearchSummary({ statePath, curatedPaths });
  assert.equal(summary.projects["chat-assistant"].quarantinedBatches, 1);
  assert.equal(summary.projects["chat-assistant"].activeBatches, 1);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("server exposes GET /api/research, POST /api/research/quarantine, and Slack digest card", async () => {
  const db = createDb(":memory:");
  const sentMessages = [];
  const slack = createSlackService({
    db,
    fetchImpl: async (_url, opts) => {
      sentMessages.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, ts: "123.456" }), text: async () => "ok" };
    },
  });
  const scheduler = new TrainingScheduler({ db, slack });

  let quarantined = null;
  const server = createApp({
    db,
    scheduler,
    slack,
    researchSummaryFn: () => ({
      updatedAt: "2026-12-10T20:00:00.000Z",
      projects: { "domain-writer": { activeCuratedSft: 4, activeCuratedDpo: 2 } },
      recentBatches: [],
      recentRuns: [],
      evidenceCandidates: [],
      pendingEvidenceCount: 0,
    }),
    quarantineBatchFn: ({ batchId, reason }) => {
      quarantined = { batchId, reason };
      return { ok: true, batch: { batchId, status: "quarantined" } };
    },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const r1 = await fetch(`${base}/api/research`).then((r) => r.json());
    assert.equal(r1.ok, true);
    assert.equal(r1.projects["domain-writer"].activeCuratedSft, 4);

    const r2 = await fetch(`${base}/api/research/quarantine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ batchId: "b-123", reason: "regression" }),
    }).then((r) => r.json());
    assert.equal(r2.ok, true);
    assert.deepEqual(quarantined, { batchId: "b-123", reason: "regression" });

    // Verify Slack buildMessage handles research_digest & escapes special chars safely
    const msg = slack.buildMessage("research_digest", {
      title: "Daily Research <test> & Curation",
      summary: "Added +3 SFT & +2 DPO",
      details: "- domain-writer: 0 <issues>",
    });
    assert.ok(msg.blocks.some((b) => b.text?.text?.includes("&lt;issues&gt;")));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
