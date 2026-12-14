import test from "node:test";
import assert from "node:assert/strict";
import { assertSyntheticPayload, callInferway, getInferwayStatus } from "../src/free-teachers.mjs";

test("getInferwayStatus reflects INFERWAY_API_KEY and fallback model", () => {
  assert.equal(getInferwayStatus({}).ready, false);
  const ready = getInferwayStatus({ INFERWAY_API_KEY: "test-key" });
  assert.equal(ready.ready, true);
  assert.equal(ready.primaryModel, "qwen/qwen4-35b-a3b-uncensored");
  assert.deepEqual(ready.fallbackModels, ["inferway/qwen3.8-27b-uncensored"]);
});

test("assertSyntheticPayload blocks Slack tokens and assistant.db paths from leaking externally", () => {
  assert.throws(
    () => assertSyntheticPayload([{ role: "user", content: "token is xoxb-1234567890-abcdef" }]),
    /Blocked external API call/
  );
  assert.throws(
    () => assertSyntheticPayload([{ role: "user", content: "dump C:\\focus\\data\\assistant.db" }]),
    /Blocked external API call/
  );
  assert.doesNotThrow(() =>
    assertSyntheticPayload([{ role: "user", content: "Generate 3 synthetic Arabic reminders." }])
  );
});

test("callInferway falls back to secondary free model on HTTP 429", async () => {
  const seenModels = [];
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenModels.push(body.model);
    if (body.model === "qwen/qwen4-35b-a3b-uncensored") {
      return new Response("rate limited", { status: 429 });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"ok": true}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const out = await callInferway({
    env: { INFERWAY_API_KEY: "test-key" },
    messages: [{ role: "user", content: "Return JSON" }],
    fetchImpl: fakeFetch,
  });

  assert.equal(out.ok, true);
  assert.equal(out.model, "inferway/qwen3.8-27b-uncensored");
  assert.deepEqual(seenModels, ["qwen/qwen4-35b-a3b-uncensored", "inferway/qwen3.8-27b-uncensored"]);
  assert.equal(out.failovers.length, 1);
});
