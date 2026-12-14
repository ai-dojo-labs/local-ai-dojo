/**
 * Inferway Free API Client for AI Training Center (offline synthetic & red-team data ONLY).
 *
 * Uses Inferway's free OpenAI-compatible tier:
 *   - Primary:  qwen/qwen4-35b-a3b-uncensored (2M tokens/day free)
 *   - Fallback: inferway/qwen3.8-27b-uncensored (600K tokens/day free)
 *
 * NEVER use external APIs for live private user / Slack / Telegram data.
 */

export const INFERWAY_BASE_URL = "https://api.inferway.ai/v1";
export const INFERWAY_FREE_MODELS = [
  "qwen/qwen4-35b-a3b-uncensored",
  "inferway/qwen3.8-27b-uncensored",
];

const PRIVATE_LEAK_RE =
  /(?:xox[bpa]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|assistant\.db|TELEGRAM_BOT_TOKEN|SLACK_BOT_TOKEN|BEGIN PRIVATE KEY)/i;

/**
 * Guard against accidentally sending personal/secret data to an external API.
 */
export function assertSyntheticPayload(messages) {
  for (const m of messages || []) {
    const content = String(m?.content || "");
    if (PRIVATE_LEAK_RE.test(content)) {
      throw new Error("Blocked external API call: payload looks like it contains private tokens or local assistant DB data.");
    }
  }
}

export function getInferwayStatus(env = process.env) {
  const key = String(env.INFERWAY_API_KEY || "").trim();
  const primaryModel = String(env.INFERWAY_MODEL || "").trim() || INFERWAY_FREE_MODELS[0];
  return {
    id: "inferway",
    name: "Inferway",
    ready: Boolean(key),
    baseUrl: INFERWAY_BASE_URL,
    envKey: "INFERWAY_API_KEY",
    primaryModel,
    fallbackModels: INFERWAY_FREE_MODELS.filter((m) => m !== primaryModel),
    freeQuota: "2M tokens/day qwen/qwen4-35b-a3b-uncensored; 600K/day inferway/qwen3.8-27b-uncensored",
  };
}

/**
 * Call Inferway's OpenAI-compatible chat endpoint with automatic fallback across free models on 429/5xx.
 */
export async function callInferway({
  messages,
  model = null,
  temperature = 0.5,
  maxTokens = 1400,
  jsonMode = false,
  timeoutMs = 60000,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("messages must be a non-empty array");
  }
  assertSyntheticPayload(messages);

  const apiKey = String(env.INFERWAY_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("INFERWAY_API_KEY is not set in .env");
  }

  const configured = String(env.INFERWAY_MODEL || "").trim();
  const modelsToTry = model
    ? [model]
    : [...new Set([configured || INFERWAY_FREE_MODELS[0], ...INFERWAY_FREE_MODELS])];

  const errors = [];
  for (const targetModel of modelsToTry) {
    const body = {
      model: targetModel,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false,
      ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
    };

    try {
      const res = await fetchImpl(`${INFERWAY_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        errors.push(`${targetModel}: HTTP ${res.status} ${errBody.slice(0, 140)}`);
        continue;
      }

      const data = await res.json();
      const content = String(data?.choices?.[0]?.message?.content || "").trim();
      if (!content) {
        errors.push(`${targetModel}: empty completion`);
        continue;
      }

      return {
        ok: true,
        provider: "inferway",
        model: targetModel,
        content,
        usage: data?.usage || null,
        failovers: errors,
      };
    } catch (err) {
      errors.push(`${targetModel}: ${err?.message || String(err)}`);
    }
  }

  throw new Error(`Inferway call failed: ${errors.join(" | ")}`);
}
