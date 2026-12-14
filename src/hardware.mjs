import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CACHE_ROOT, CENTER_ROOT, getConfig, loadProjectsConfig } from "./env.mjs";

const execFileAsync = promisify(execFile);

function toNum(val) {
  const s = String(val ?? "").trim();
  if (!s || s === "[N/A]" || s === "N/A") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export async function queryNvidiaSmi() {
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      [
        "--query-gpu=index,uuid,name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu",
        "--format=csv,noheader,nounits",
      ],
      { timeout: 4000, windowsHide: true }
    );
    const gpus = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(",").map((p) => p.trim());
      if (parts.length < 8) continue;
      gpus.push({
        index: Number(parts[0]),
        uuid: parts[1],
        name: parts[2],
        memoryTotalMb: toNum(parts[3]),
        memoryUsedMb: toNum(parts[4]),
        memoryFreeMb: toNum(parts[5]),
        utilizationPct: toNum(parts[6]),
        temperatureC: toNum(parts[7]),
      });
    }
    return { ok: true, gpus };
  } catch (err) {
    return { ok: false, gpus: [], error: err?.message || String(err) };
  }
}

export async function queryComputeApps() {
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      [
        "--query-compute-apps=gpu_uuid,pid,process_name,used_memory",
        "--format=csv,noheader,nounits",
      ],
      { timeout: 4000, windowsHide: true }
    );
    const apps = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(",").map((p) => p.trim());
      if (parts.length < 4) continue;
      apps.push({
        gpuUuid: parts[0],
        pid: toNum(parts[1]),
        processName: parts[2],
        usedMemoryMb: toNum(parts[3]),
      });
    }
    return apps;
  } catch {
    return [];
  }
}

export function getDiskStats(drivePath) {
  try {
    const s = fs.statfsSync(drivePath);
    const totalBytes = Number(s.blocks) * Number(s.bsize);
    const freeBytes = Number(s.bavail) * Number(s.bsize);
    return {
      path: drivePath,
      ok: true,
      totalGb: Number((totalBytes / 1024 ** 3).toFixed(2)),
      freeGb: Number((freeBytes / 1024 ** 3).toFixed(2)),
      usedGb: Number(((totalBytes - freeBytes) / 1024 ** 3).toFixed(2)),
    };
  } catch (err) {
    return { path: drivePath, ok: false, freeGb: 0, totalGb: 0, usedGb: 0, error: err?.message };
  }
}

export async function queryOllama(ollamaHost) {
  const base = (ollamaHost || getConfig().ollamaHost).replace(/\/$/, "");
  try {
    const verRes = await fetch(`${base}/api/version`, { signal: AbortSignal.timeout(2500) });
    if (!verRes.ok) {
      return { ok: false, host: base, error: `HTTP ${verRes.status}`, loadedModels: [], modelsCount: 0 };
    }
    const verJson = await verRes.json().catch(() => ({}));
    const [psRes, tagsRes] = await Promise.allSettled([
      fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(2500) }),
      fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(2500) }),
    ]);
    let loadedModels = [];
    if (psRes.status === "fulfilled" && psRes.value.ok) {
      const psData = await psRes.value.json().catch(() => ({}));
      loadedModels = (psData.models || []).map((m) => ({
        name: m.name,
        sizeGb: m.size ? Number((m.size / 1024 ** 3).toFixed(2)) : null,
        sizeVramGb: m.size_vram ? Number((m.size_vram / 1024 ** 3).toFixed(2)) : null,
        expiresAt: m.expires_at || null,
      }));
    }
    let models = [];
    if (tagsRes.status === "fulfilled" && tagsRes.value.ok) {
      const tagsData = await tagsRes.value.json().catch(() => ({}));
      models = (tagsData.models || []).map((m) => ({
        name: m.name,
        sizeGb: m.size ? Number((m.size / 1024 ** 3).toFixed(2)) : null,
        modifiedAt: m.modified_at || null,
      }));
    }
    return {
      ok: true,
      host: base,
      version: verJson.version || "unknown",
      loadedModels,
      modelsCount: models.length,
      models,
    };
  } catch (err) {
    return {
      ok: false,
      host: base,
      error: err?.message || "unreachable",
      loadedModels: [],
      modelsCount: 0,
      models: [],
    };
  }
}

export async function getHardwareSnapshot({ includeOllamaModels = false } = {}) {
  const cfg = getConfig();
  const [smi, computeApps, ollama] = await Promise.all([
    queryNvidiaSmi(),
    queryComputeApps(),
    queryOllama(cfg.ollamaHost),
  ]);

  const trainingGpu =
    smi.gpus.find((g) => g.uuid === cfg.trainingGpuUuid) ||
    smi.gpus.find((g) => g.index === 0) ||
    null;
  const inferenceGpu =
    smi.gpus.find((g) => g.uuid === cfg.inferenceGpuUuid) ||
    smi.gpus.find((g) => g.index === 1) ||
    null;

  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const ram = {
    totalGb: Number((totalMem / 1024 ** 3).toFixed(2)),
    freeGb: Number((freeMem / 1024 ** 3).toFixed(2)),
    usedGb: Number(((totalMem - freeMem) / 1024 ** 3).toFixed(2)),
    usedPct: Number((((totalMem - freeMem) / totalMem) * 100).toFixed(1)),
  };

  const primaryDrive = path.parse(CENTER_ROOT).root || "/";
  const systemDrive = process.platform === "win32" ? "C:\\" : "/";
  const disks = {
    e: getDiskStats(primaryDrive),
    c: getDiskStats(systemDrive),
    primary: getDiskStats(primaryDrive),
    system: getDiskStats(systemDrive),
  };

  if (!includeOllamaModels && ollama.models) {
    ollama.models = ollama.models.slice(0, 30);
  }

  return {
    capturedAt: new Date().toISOString(),
    trainingGpu,
    inferenceGpu,
    gpus: smi.gpus,
    computeApps,
    ram,
    disks,
    ollama,
  };
}

export function getDirSizeBytes(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      try {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          stack.push(full);
        } else if (ent.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {
        // ignore transient files
      }
    }
  }
  return total;
}

export function getStorageSummary() {
  const caches = {};
  for (const name of ["hf", "uv", "pip", "torch", "tmp"]) {
    const p = path.join(CACHE_ROOT, name);
    const bytes = getDirSizeBytes(p);
    caches[name] = {
      path: p,
      bytes,
      gb: Number((bytes / 1024 ** 3).toFixed(2)),
    };
  }
  const outputs = {};
  for (const proj of loadProjectsConfig()) {
    const outPath = proj.paths?.outputsDir;
    if (!outPath) continue;
    const bytes = getDirSizeBytes(outPath);
    outputs[proj.id] = {
      path: outPath,
      bytes,
      gb: Number((bytes / 1024 ** 3).toFixed(2)),
    };
  }
  const primaryDrive = path.parse(CENTER_ROOT).root || "/";
  const systemDrive = process.platform === "win32" ? "C:\\" : "/";
  return {
    caches,
    outputs,
    drives: {
      e: getDiskStats(primaryDrive),
      c: getDiskStats(systemDrive),
    },
  };
}
