import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb } from "../src/db.mjs";
import { createSlackService, escapeSlackText } from "../src/slack.mjs";

function withEnv(vars, fn) {
  return async () => {
    const prev = {};
    for (const [k, v] of Object.entries(vars)) {
      prev[k] = process.env[k];
      process.env[k] = v;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-slack-scn-"));
    const db = createDb(path.join(dir, "test.db"));
    try {
      await fn(db);
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const ok = (body) => new Response(JSON.stringify(body));

test("escapeSlackText neutralises Slack control characters", () => {
  assert.equal(escapeSlackText("<module> & <!channel>"), "&lt;module&gt; &amp; &lt;!channel&gt;");
});

test(
  "failure message escapes error text, strips fences and labels dry runs",
  withEnv({ SLACK_BOT_TOKEN: "xoxb-test", SLACK_WEBHOOK_URL: "", DASHBOARD_URL: "https://tc.example.ts.net:4700" }, async (db) => {
    let posted = null;
    const slack = createSlackService({
      db,
      fetchImpl: async (url, opts) => {
        posted = JSON.parse(opts.body);
        return ok({ ok: true, channel: "C1", ts: "1.0" });
      },
    });
    const res = await slack.notifyEvent("job_failed", {
      jobId: "job_x",
      projectId: "domain-writer",
      dryRun: true,
      errorMessage: "Traceback <module>\n```injected``` & <!channel>",
    });
    assert.equal(res.ok, true);
    const json = JSON.stringify(posted.blocks);
    assert.match(posted.text, /^\[DRY RUN\] /);
    assert.ok(json.includes("&lt;module&gt;"));
    assert.ok(json.includes("&lt;!channel&gt;"), "must not ping @channel");
    assert.ok(!json.includes("```injected```"));
    assert.ok(json.includes("https://tc.example.ts.net:4700|Open Dashboard"));
  }),
);

test(
  "bot failure falls back to webhook so the alert still lands",
  withEnv({ SLACK_BOT_TOKEN: "xoxb-revoked", SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/X" }, async (db) => {
    const hits = [];
    const slack = createSlackService({
      db,
      fetchImpl: async (url) => {
        hits.push(String(url));
        if (String(url).includes("hooks.slack.com")) return new Response("ok");
        return ok({ ok: false, error: "token_revoked" });
      },
    });
    const res = await slack.notifyEvent("job_cancelled", { jobId: "job_c", projectId: "chat-assistant" });
    assert.equal(res.ok, true);
    assert.equal(res.channel, "webhook");
    assert.equal(res.fallbackFrom, "token_revoked");
    const statuses = db.listNotifications(5).map((n) => n.status).sort();
    assert.deepEqual(statuses, ["failed", "sent"]);
  }),
);

test(
  "rate limited requests are retried after Retry-After",
  withEnv({ SLACK_BOT_TOKEN: "xoxb-test", SLACK_WEBHOOK_URL: "" }, async (db) => {
    let calls = 0;
    const slack = createSlackService({
      db,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) return new Response("", { status: 429, headers: { "Retry-After": "1" } });
        return ok({ ok: true, channel: "C1", ts: "2.0" });
      },
    });
    const res = await slack.notifyEvent("job_started", { jobId: "job_s", projectId: "domain-writer" });
    assert.equal(res.ok, true);
    assert.equal(calls, 2);
  }),
);

test(
  "skipped runs stay quiet unless enabled or forced",
  withEnv({ SLACK_BOT_TOKEN: "xoxb-test", SLACK_NOTIFY_SKIPPED: "false" }, async (db) => {
    let calls = 0;
    const slack = createSlackService({
      db,
      fetchImpl: async () => {
        calls += 1;
        return ok({ ok: true, channel: "C1", ts: "3.0" });
      },
    });
    const quiet = await slack.notifyEvent("job_skipped", { projectId: "domain-writer" });
    assert.equal(quiet.skipped, true);
    assert.equal(calls, 0);
    const forced = await slack.notifyEvent("job_skipped", { projectId: "domain-writer", forceNotify: true });
    assert.equal(forced.ok, true);
    assert.equal(calls, 1);
  }),
);
