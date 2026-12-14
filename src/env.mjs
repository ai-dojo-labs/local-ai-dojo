import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CENTER_ROOT = path.resolve(process.env.TC_ROOT || path.join(__dirname, ".."));
export const CONFIG_DIR = path.join(CENTER_ROOT, "config");
export const CACHE_ROOT = path.join(CENTER_ROOT, "cache");
export const DATA_DIR = path.join(CENTER_ROOT, "data");
export const LOGS_DIR = path.join(CENTER_ROOT, "logs");
export const JOB_LOGS_DIR = path.join(LOGS_DIR, "jobs");
export const WEB_DIR = path.join(CENTER_ROOT, "web");
export const DEFAULT_ENV_PATH = path.resolve(process.env.TC_ENV_PATH || path.join(CENTER_ROOT, ".env"));
export const DEFAULT_DB_PATH = path.resolve(
  process.env.TC_DB_PATH || path.join(DATA_DIR, "training-center.db")
);
export const LOCK_FILE_PATH = path.resolve(
  process.env.TC_LOCK_PATH || path.join(DATA_DIR, "gpu-3060.lock.json")
);

export const DEFAULT_TRAINING_GPU_UUID = "";
export const DEFAULT_INFERENCE_GPU_UUID = "";

export function ensureRuntimeDirs() {
  for (const dir of [
    CACHE_ROOT,
    path.join(CACHE_ROOT, "hf"),
    path.join(CACHE_ROOT, "uv"),
    path.join(CACHE_ROOT, "pip"),
    path.join(CACHE_ROOT, "torch"),
    path.join(CACHE_ROOT, "tmp"),
    DATA_DIR,
    LOGS_DIR,
    JOB_LOGS_DIR,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function stripQuotes(raw) {
  const s = String(raw ?? "").trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseEnvContent(text) {
  const values = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = stripQuotes(trimmed.slice(eq + 1));
    values[key] = val;
  }
  return values;
}

export function loadEnv({ envPath = DEFAULT_ENV_PATH, override = false } = {}) {
  if (!fs.existsSync(envPath)) return {};
  const text = fs.readFileSync(envPath, "utf8");
  const parsed = parseEnvContent(text);
  for (const [key, value] of Object.entries(parsed)) {
    if (override || process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  return parsed;
}

function formatEnvValue(val) {
  const str = String(val ?? "");
  if (str === "") return "";
  if (/[\s#"']/.test(str)) {
    return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return str;
}

export function updateEnvFile(patch, { envPath = DEFAULT_ENV_PATH } = {}) {
  const dir = path.dirname(envPath);
  fs.mkdirSync(dir, { recursive: true });
  const existingText = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const lines = existingText ? existingText.split(/\r?\n/) : [];
  const handled = new Set();

  const updatedLines = lines.map((line) => {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!m) return line;
    const key = m[1];
    if (Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined) {
      handled.add(key);
      const val = String(patch[key] ?? "");
      process.env[key] = val;
      return `${key}=${formatEnvValue(val)}`;
    }
    return line;
  });

  for (const [key, rawVal] of Object.entries(patch)) {
    if (rawVal === undefined || handled.has(key)) continue;
    const val = String(rawVal ?? "");
    process.env[key] = val;
    updatedLines.push(`${key}=${formatEnvValue(val)}`);
  }

  const normalized = updatedLines.join("\n").replace(/\n+$/, "") + "\n";
  fs.writeFileSync(envPath, normalized, "utf8");
  return parseEnvContent(normalized);
}

export function maskSecret(value) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  if (s.length <= 8) return "*".repeat(s.length);
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

export function normalizeSlackChannelName(raw) {
  const cleaned = String(raw ?? "ai-training")
    .trim()
    .replace(/^#+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "ai-training";
}

export function getConfig() {
  return {
    port: Number(process.env.PORT || 4700),
    host: (process.env.HOST || "127.0.0.1").trim(),
    ollamaHost: (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").trim().replace(/\/$/, ""),
    ollamaModels: (process.env.OLLAMA_MODELS || path.join(CENTER_ROOT, "models")).trim(),
    trainingGpuUuid: (process.env.TRAINING_GPU_UUID || DEFAULT_TRAINING_GPU_UUID).trim(),
    inferenceGpuUuid: (process.env.INFERENCE_GPU_UUID || DEFAULT_INFERENCE_GPU_UUID).trim(),
    trainingPython: (process.env.TRAINING_PYTHON || "python").trim(),
    llamaCppDir: (process.env.LLAMA_CPP_DIR || "").trim(),
    llamaBinDir: (process.env.LLAMA_BIN_DIR || "").trim(),
    dashboardUrl: (process.env.DASHBOARD_URL || "").trim().replace(/\/$/, ""),
    slackBotToken: (process.env.SLACK_BOT_TOKEN || "").trim(),
    slackWebhookUrl: (process.env.SLACK_WEBHOOK_URL || "").trim(),
    slackChannel: normalizeSlackChannelName(process.env.SLACK_CHANNEL || "ai-training"),
    slackNotifySkipped: String(process.env.SLACK_NOTIFY_SKIPPED || "false").toLowerCase() === "true",
    slackNotifyDryRuns: String(process.env.SLACK_NOTIFY_DRY_RUNS || "false").toLowerCase() === "true",
  };
}

export function getPublicConfig() {
  const cfg = getConfig();
  return {
    port: cfg.port,
    host: cfg.host,
    ollamaHost: cfg.ollamaHost,
    ollamaModels: cfg.ollamaModels,
    trainingGpuUuid: cfg.trainingGpuUuid,
    inferenceGpuUuid: cfg.inferenceGpuUuid,
    trainingPython: cfg.trainingPython,
    llamaCppDir: cfg.llamaCppDir,
    llamaBinDir: cfg.llamaBinDir,
    hasSlackBotToken: Boolean(cfg.slackBotToken),
    slackBotTokenMasked: maskSecret(cfg.slackBotToken),
    hasSlackWebhookUrl: Boolean(cfg.slackWebhookUrl),
    slackWebhookUrlMasked: maskSecret(cfg.slackWebhookUrl),
    slackChannel: cfg.slackChannel,
    slackNotifySkipped: cfg.slackNotifySkipped,
  };
}

export function getSharedCacheEnv({ forWsl = false } = {}) {
  const cfg = getConfig();
  const base = forWsl ? (process.env.WSL_CACHE_ROOT || "/tmp/local-ai-dojo-cache") : CACHE_ROOT;
  const sep = forWsl ? "/" : path.sep;
  const hf = `${base}${sep}hf`;
  const torchDir = `${base}${sep}torch`;
  const pipDir = `${base}${sep}pip`;
  const uvDir = `${base}${sep}uv`;
  const tmpDir = `${base}${sep}tmp`;
  return {
    HF_HOME: hf,
    HF_HUB_CACHE: `${hf}${sep}hub`,
    HUGGINGFACE_HUB_CACHE: `${hf}${sep}hub`,
    HF_DATASETS_CACHE: `${hf}${sep}datasets`,
    TORCH_HOME: torchDir,
    PIP_CACHE_DIR: pipDir,
    UV_CACHE_DIR: uvDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    TMPDIR: tmpDir,
    OLLAMA_MODELS: cfg.ollamaModels,
    OLLAMA_HOST: cfg.ollamaHost,
    CUDA_DEVICE_ORDER: "PCI_BUS_ID",
    ...(cfg.trainingGpuUuid ? { CUDA_VISIBLE_DEVICES: cfg.trainingGpuUuid } : {}),
  };
}

export function loadProjectsConfig(configPath = path.join(CONFIG_DIR, "projects.json")) {
  if (!fs.existsSync(configPath)) return [];
  const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  return Array.isArray(parsed.projects) ? parsed.projects : [];
}
