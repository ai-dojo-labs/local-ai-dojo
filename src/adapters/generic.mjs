import fs from "node:fs";
import path from "node:path";
import { getSharedCacheEnv } from "../env.mjs";

export function extractTcResult(logText) {
  const lines = String(logText || "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i].indexOf("[TC_RESULT]");
    if (idx >= 0) {
      const jsonStr = lines[i].slice(idx + "[TC_RESULT]".length).trim();
      try {
        return JSON.parse(jsonStr);
      } catch {
        // continue
      }
    }
  }
  return null;
}

/**
 * Universal config-driven adapter for any project in config/projects.json.
 * Supports Windows PowerShell (.ps1), cross-platform shell (.sh), Python (.py), Node (.mjs/.js), and WSL scripts.
 */
export function buildCommand(job, project) {
  const sharedEnv = getSharedCacheEnv({ forWsl: project.runtime === "wsl" });
  const root = project.paths?.trainRoot || project.paths?.root || process.cwd();
  const script =
    job.mode === "eval_only" && project.paths?.evalScript
      ? project.paths.evalScript
      : project.paths?.script;

  if (!script) {
    throw new Error(`Project '${project.id}' has no configured paths.script in config/projects.json`);
  }

  const budgets = project.budgets || {};
  const maxSft = job.maxSftSamples ?? budgets.maxSftSamples ?? 500;
  const maxDpo = job.maxDpoPairs ?? budgets.maxDpoPairs ?? 250;
  const maxEpochs = job.maxEpochs ?? budgets.maxEpochs ?? 2;
  const maxRuntime = job.maxRuntimeMinutes ?? budgets.maxRuntimeMinutes ?? 240;

  if (project.runtime === "wsl") {
    const wslCmd = [
      `cd "${project.paths?.wslRoot || root}"`,
      `python3 "${script}" --max-sft ${maxSft} --max-epochs ${maxEpochs}` +
        (job.dryRun ? " --dry-run" : "") +
        (job.mode === "eval_only" ? " --eval-only" : ""),
    ].join(" && ");
    return {
      command: "wsl.exe",
      args: ["bash", "-lc", wslCmd],
      cwd: root,
      env: { ...process.env, ...sharedEnv },
      displayCommand: `wsl bash -lc "${wslCmd}"`,
    };
  }

  const ext = path.extname(script).toLowerCase();
  if (ext === ".ps1") {
    const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script];
    if (job.mode === "eval_only") args.push("-EvalOnly");
    if (job.dryRun) args.push("-DryRun");
    if (job.forceTrain) args.push("-ForceTrain");
    if (maxSft) args.push("-MaxSftSamples", String(maxSft));
    if (maxDpo) args.push("-MaxDpoPairs", String(maxDpo));
    if (maxEpochs) args.push("-MaxEpochs", String(maxEpochs));
    if (maxRuntime) args.push("-MaxRuntimeMinutes", String(maxRuntime));
    return {
      command: "powershell.exe",
      args,
      cwd: root,
      env: { ...process.env, ...sharedEnv },
      displayCommand: `powershell.exe ${args.join(" ")}`,
    };
  }

  if (ext === ".mjs" || ext === ".js") {
    const args = [script];
    if (job.mode === "eval_only") args.push("--eval-only");
    if (job.dryRun) args.push("--dry-run");
    if (job.forceTrain) args.push("--force");
    return {
      command: process.execPath,
      args,
      cwd: root,
      env: { ...process.env, ...sharedEnv },
      displayCommand: `node ${args.join(" ")}`,
    };
  }

  if (ext === ".py") {
    const py = sharedEnv?.TRAINING_PYTHON || process.env.TRAINING_PYTHON || "python";
    const args = [script, "--max-samples", String(maxSft), "--epochs", String(maxEpochs)];
    if (job.dryRun) args.push("--dry-run");
    if (job.mode === "eval_only") args.push("--eval-only");
    return {
      command: py,
      args,
      cwd: root,
      env: { ...process.env, ...sharedEnv },
      displayCommand: `${py} ${args.join(" ")}`,
    };
  }

  // Default: POSIX shell script (.sh)
  const args = [script];
  if (job.dryRun) args.push("--dry-run");
  if (job.mode === "eval_only") args.push("--eval-only");
  return {
    command: "bash",
    args,
    cwd: root,
    env: { ...process.env, ...sharedEnv },
    displayCommand: `bash ${args.join(" ")}`,
  };
}

export function parseResult({ project, stdout = "", stderr = "" }) {
  const logText = `${stdout}\n${stderr}`;
  const tc = extractTcResult(logText);
  if (tc) {
    return {
      skipped: Boolean(tc.skipped),
      promoted: Boolean(tc.promoted),
      modelName: tc.modelName || tc.candidateModel || project.championModel || null,
      championAfter: tc.championAfter || tc.championModel || project.championModel || null,
      summary: typeof tc.summary === "object" && tc.summary !== null ? tc.summary : { message: tc.summary || `${project.name} finished.` },
      benchmarks: Array.isArray(tc.benchmarks) ? tc.benchmarks : [],
    };
  }

  if (/\[SKIP\]/i.test(logText)) {
    return {
      skipped: true,
      promoted: false,
      modelName: project.championModel || null,
      championAfter: project.championModel || null,
      summary: { message: "Skipped (no new training signal)." },
      benchmarks: [],
    };
  }

  const promotedMatch = logText.match(/\[PROMOTED\].*?:\s*([^\s(]+)/i);
  const scoreMatch = logText.match(/challenger=([\d.]+)%?/i);
  const baseMatch = logText.match(/champion=([\d.]+)%?/i);

  const summary = {};
  if (scoreMatch) summary.primaryScore = Number(scoreMatch[1]);
  if (baseMatch) summary.baselineScore = Number(baseMatch[1]);

  if (project.paths?.historyFile && fs.existsSync(project.paths.historyFile)) {
    try {
      const hist = JSON.parse(fs.readFileSync(project.paths.historyFile, "utf8"));
      const last = Array.isArray(hist) ? hist.at(-1) : hist?.runs?.at(-1);
      if (last && typeof last === "object") {
        summary.lastHistoryEntry = last;
      }
    } catch {
      // ignore malformed history
    }
  }

  return {
    skipped: false,
    promoted: Boolean(promotedMatch),
    modelName: promotedMatch ? promotedMatch[1] : project.championModel || null,
    championAfter: promotedMatch ? promotedMatch[1] : project.championModel || null,
    summary,
    benchmarks: [],
  };
}
