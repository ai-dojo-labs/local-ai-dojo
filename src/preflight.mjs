import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getConfig } from "./env.mjs";
import { getHardwareSnapshot, queryOllama } from "./hardware.mjs";

const execFileAsync = promisify(execFile);

async function tryRecoverOllama(ollamaHost) {
  // Optional recovery command configured via OLLAMA_RECOVERY_CMD in .env
  const cmd = String(process.env.OLLAMA_RECOVERY_CMD || "").trim();
  if (cmd) {
    try {
      await execFileAsync(process.platform === "win32" ? "cmd.exe" : "bash", [
        process.platform === "win32" ? "/c" : "-lc",
        cmd,
      ], { timeout: 10000, windowsHide: true });
    } catch {
      // ignore
    }
    for (let i = 0; i < 6; i += 1) {
      await new Promise((r) => setTimeout(r, 2000));
      const status = await queryOllama(ollamaHost);
      if (status.ok) return status;
    }
  }
  return queryOllama(ollamaHost);
}

export async function runPreflight({
  project = null,
  mode = "train",
  dryRun = false,
  attemptOllamaRecovery = true,
  snapshotOverride = null,
} = {}) {
  const cfg = getConfig();
  const snapshot = snapshotOverride || (await getHardwareSnapshot());
  const checks = [];

  const minVramMb = project?.minVramMb ?? 9000;
  const minRamGb = project?.minRamGb ?? 8;
  const minDiskGb = project?.minDiskGb ?? 15;
  const needsOllama =
    mode === "eval_only" || (project ? Boolean(project.requiresOllama) : true);

  // 1. RTX 3060 Training GPU check
  const gpu0 = snapshot.trainingGpu;
  if (!gpu0) {
    checks.push({
      name: "gpu_rtx3060",
      status: "fail",
      detail: `Training GPU (${cfg.trainingGpuUuid}) not detected by nvidia-smi`,
    });
  } else if (dryRun) {
    checks.push({
      name: "gpu_rtx3060",
      status: "pass",
      detail: `${gpu0.name}: ${gpu0.memoryFreeMb}/${gpu0.memoryTotalMb} MiB free (dry-run mode)`,
    });
  } else if (mode !== "eval_only" && (gpu0.memoryFreeMb ?? 0) < minVramMb) {
    checks.push({
      name: "gpu_rtx3060",
      status: "fail",
      detail: `${gpu0.name} free VRAM ${gpu0.memoryFreeMb} MiB < required ${minVramMb} MiB`,
    });
  } else {
    checks.push({
      name: "gpu_rtx3060",
      status: "pass",
      detail: `${gpu0.name}: ${gpu0.memoryFreeMb}/${gpu0.memoryTotalMb} MiB free (${gpu0.temperatureC ?? "?"}°C)`,
    });
  }

  // 2. Check for rogue heavy CUDA compute processes on RTX 3060
  if (gpu0 && !dryRun && mode !== "eval_only") {
    const heavyApps = (snapshot.computeApps || []).filter(
      (a) =>
        a.gpuUuid === gpu0.uuid &&
        a.usedMemoryMb !== null &&
        a.usedMemoryMb > 1500
    );
    if (heavyApps.length > 0) {
      checks.push({
        name: "gpu_compute_conflict",
        status: "fail",
        detail: `RTX 3060 already occupied by CUDA process(es): ${heavyApps
          .map((a) => `${a.processName} (${a.usedMemoryMb} MiB, PID ${a.pid})`)
          .join("; ")}`,
      });
    } else {
      checks.push({
        name: "gpu_compute_conflict",
        status: "pass",
        detail: "No competing CUDA compute jobs on RTX 3060",
      });
    }
  }

  // 3. System RAM check
  if (dryRun || mode === "eval_only") {
    checks.push({
      name: "system_ram",
      status: "pass",
      detail: `${snapshot.ram.freeGb}/${snapshot.ram.totalGb} GB free`,
    });
  } else if (snapshot.ram.freeGb < minRamGb) {
    checks.push({
      name: "system_ram",
      status: "fail",
      detail: `Free RAM ${snapshot.ram.freeGb} GB < required ${minRamGb} GB for safe CPU merge/training`,
    });
  } else {
    checks.push({
      name: "system_ram",
      status: "pass",
      detail: `${snapshot.ram.freeGb}/${snapshot.ram.totalGb} GB free`,
    });
  }

  // 4. Primary workspace disk & system disk safety checks
  const eFree = snapshot.disks.e?.freeGb ?? 0;
  const cFree = snapshot.disks.c?.freeGb ?? 0;
  if (!dryRun && mode !== "eval_only" && eFree < minDiskGb) {
    checks.push({
      name: "disk_e",
      status: "fail",
      detail: `Workspace drive free space ${eFree} GB < required ${minDiskGb} GB`,
    });
  } else {
    checks.push({
      name: "disk_e",
      status: "pass",
      detail: `Workspace drive ${eFree} GB free`,
    });
  }

  if (cFree < 0.8) {
    checks.push({
      name: "disk_c",
      status: "fail",
      detail: `System drive critically low (${cFree} GB free < 0.8 GB minimum)`,
    });
  } else if (cFree < 2.0) {
    checks.push({
      name: "disk_c",
      status: "warn",
      detail: `System drive low (${cFree} GB free); training caches/temp pinned to workspace cache`,
    });
  } else {
    checks.push({
      name: "disk_c",
      status: "pass",
      detail: `System drive ${cFree} GB free`,
    });
  }

  // 5. Ollama health (pinned on RTX 2080)
  if (needsOllama) {
    let ollama = snapshot.ollama;
    if (!ollama.ok && attemptOllamaRecovery && !dryRun) {
      ollama = await tryRecoverOllama(cfg.ollamaHost);
      snapshot.ollama = ollama;
    }
    if (!ollama.ok) {
      checks.push({
        name: "ollama_2080",
        status: dryRun ? "warn" : "fail",
        detail: `Ollama unreachable at ${cfg.ollamaHost} (${ollama.error || "down"})`,
      });
    } else {
      checks.push({
        name: "ollama_2080",
        status: "pass",
        detail: `Ollama v${ollama.version} online (${ollama.modelsCount} models)`,
      });
    }
  } else {
    checks.push({
      name: "ollama_2080",
      status: "pass",
      detail: "Not required for this project",
    });
  }

  const ok = !checks.some((c) => c.status === "fail");
  return {
    ok,
    checkedAt: new Date().toISOString(),
    projectId: project?.id || null,
    mode,
    dryRun,
    checks,
    snapshot,
  };
}
