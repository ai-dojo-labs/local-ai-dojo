import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb } from "../src/db.mjs";
import { normalizeSlackChannelName } from "../src/env.mjs";
import { createSlackService } from "../src/slack.mjs";

test("normalizeSlackChannelName enforces Slack lowercase rules", () => {
  assert.equal(normalizeSlackChannelName("#AI-training"), "ai-training");
  assert.equal(normalizeSlackChannelName("  #AI Training!! "), "ai-training");
  assert.equal(normalizeSlackChannelName("ai-training"), "ai-training");
});

test("ensureTrainingChannel creates #ai-training when absent and posts notification", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-slack-test-"));
  const db = createDb(path.join(dir, "test.db"));
  const prevToken = process.env.SLACK_BOT_TOKEN;
  const prevChannel = process.env.SLACK_CHANNEL;
  process.env.SLACK_BOT_TOKEN = "xoxb-test-token-123";
  process.env.SLACK_CHANNEL = "#AI-training";

  const calls = [];
  const mockFetch = async (url, opts) => {
    const parsedUrl = new URL(url);
    const method = parsedUrl.pathname.replace("/api/", "");
    const payload = opts?.body ? JSON.parse(opts.body) : null;
    calls.push({ method, payload });

    if (method === "auth.test") {
      return new Response(JSON.stringify({ ok: true, team: "LocalDojo", user: "dojo-bot" }));
    }
    if (method === "conversations.list") {
      return new Response(
        JSON.stringify({ ok: true, channels: [{ id: "C01", name: "general", is_private: false }] })
      );
    }
    if (method === "conversations.create") {
      assert.equal(payload.name, "ai-training");
      return new Response(
        JSON.stringify({ ok: true, channel: { id: "C99", name: "ai-training", is_private: false, is_member: true } })
      );
    }
    if (method === "conversations.setTopic") {
      return new Response(JSON.stringify({ ok: true }));
    }
    if (method === "chat.postMessage") {
      return new Response(JSON.stringify({ ok: true, channel: payload.channel, ts: "1700000.001" }));
    }
    return new Response(JSON.stringify({ ok: false, error: "unexpected" }));
  };

  try {
    const slack = createSlackService({ db, fetchImpl: mockFetch });
    const ensureRes = await slack.ensureTrainingChannel();
    assert.equal(ensureRes.ok, true);
    assert.equal(ensureRes.created, true);
    assert.equal(ensureRes.channelId, "C99");
    assert.equal(ensureRes.channelName, "ai-training");

    const postRes = await slack.notifyEvent("job_succeeded", {
      jobId: "job_1",
      projectId: "domain-writer",
      projectName: "Domain Writer",
      modelName: "domain-writer-v3",
      championBefore: "domain-writer-v2",
      championAfter: "domain-writer-v3",
      promoted: true,
      durationMin: 42.5,
      benchmarkSummary: "Score 91.5 | 3/3 JSON",
    });
    assert.equal(postRes.ok, true);
    assert.equal(postRes.channel, "C99");

    const logged = db.listNotifications(10);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].status, "sent");
    assert.ok(calls.some((c) => c.method === "conversations.create"));
    assert.ok(calls.some((c) => c.method === "chat.postMessage"));
  } finally {
    if (prevToken === undefined) delete process.env.SLACK_BOT_TOKEN;
    else process.env.SLACK_BOT_TOKEN = prevToken;
    if (prevChannel === undefined) delete process.env.SLACK_CHANNEL;
    else process.env.SLACK_CHANNEL = prevChannel;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("notifyEvent uses webhook fallback and never throws on HTTP failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-slack-hook-"));
  const db = createDb(path.join(dir, "test.db"));
  const prevToken = process.env.SLACK_BOT_TOKEN;
  const prevHook = process.env.SLACK_WEBHOOK_URL;
  process.env.SLACK_BOT_TOKEN = "";
  process.env.SLACK_WEBHOOK_URL = "https://hooks.slack.com/services/T00/B00/XXX";

  const slack = createSlackService({
    db,
    fetchImpl: async () => new Response("server error", { status: 500 }),
  });

  try {
    const res = await slack.notifyEvent("job_failed", {
      jobId: "job_fail",
      projectId: "chat-assistant",
      errorMessage: "OOM error",
    });
    assert.equal(res.ok, false);
    const logged = db.listNotifications(5);
    assert.equal(logged[0].status, "failed");
    assert.equal(logged[0].channel, "webhook");
  } finally {
    if (prevToken === undefined) delete process.env.SLACK_BOT_TOKEN;
    else process.env.SLACK_BOT_TOKEN = prevToken;
    if (prevHook === undefined) delete process.env.SLACK_WEBHOOK_URL;
    else process.env.SLACK_WEBHOOK_URL = prevHook;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
